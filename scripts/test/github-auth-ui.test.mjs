import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { verifyOwnerVoiceprintControls } from '../verify-voiceprint-ui.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';
import deferred from './fixtures/deferred.cjs';

const PROFILE_ID = 'alice';
const LOGIN = 'alice';
const SIGNED_IN = `已登录 ${LOGIN}`;
const PROJECT_REPO = 'example-org/web-agent-hub';

const required = { type: 'github.auth_status', hostId: 'host-0', sessionId: 'chat',
  payload: { profileId: PROFILE_ID, status: 'auth_required', repo: PROJECT_REPO, displayName: 'Dev PC' } };

let browser, site;
before(async () => {
  site = await serveLocalSite();
  browser = await launchBrowser();
});
after(async () => {
  try { await browser?.close(); }
  finally {
    if (site) {
      await site.close();
      assert.deepEqual(site.unexpected, []);
    }
  }
});

async function fixture(width, ...options) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
  try {
    return await setupFixture(context, ...options);
  } catch (error) {
    await context.close();
    throw error;
  }
}

test('PWA Azure TTS reads prose without ASR, resumes blocked playback, respects syncing/pagination, and fits 360/390/1280px (#1609)', async () => {
  for (const width of [360, 390, 1280]) {
    const f = await fixture(width), { page } = f;
    const ttsCalls = [];
    try {
      await page.route('**/api/speech/tts', (route) => {
        ttsCalls.push(route.request().postDataJSON());
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg', 'X-Speech-Provider': 'azure' },
          body: Buffer.from('mock-azure-mp3'),
        });
      });
      await page.evaluate(() => {
        window.SidebarI18n.setLanguage('zh-CN');
        window.Audio = class extends EventTarget {
          src = '';
          constructor() { super(); window.__ttsAudio = this; }
          pause() {}
          async play() {
            if (!window.__ttsAllowed) {
              window.__ttsAllowed = true;
              throw new DOMException('User gesture required', 'NotAllowedError');
            }
          }
        };
      });

      // Pure Azure TTS: zero microphone/ASR buttons in composer
      assert.equal(await page.locator('#pwa-voice-record').count(), 0);

      for (const adapter of ['dsh', 'copilot-cli']) {
        await page.evaluate((adapterType) => {
          const app = window.uxFixture;
          app.state.hosts[0].adapterType = adapterType;
          app.state.sessions[0].agentType = adapterType;
          app.state.activeSessionId = 'chat';
          app.state.loadingSession = false;
          app.state.syncingSessionState = false;
          app.state.messagePaging = { viewingOlder: false };
          app.state.messages = [{
            messageId: `reply-${adapterType}`,
            role: 'assistant',
            turnId: `turn-${adapterType}`,
            content: '可读正文 **摘要**，`StackChan` 与 `Mobile Robot` 在 `showApp()` 后触发，见 [文档](HTTPS://EXAMPLE.TEST/private?k=1)。\n````md\n```js\nprivateCode()\n```\n````\n双反引号调用 ``secretInline(`x`)``、表达式 `const x = a && b;` 和未闭合围栏：\n```py\nleakToEof()',
          }];
          app.renderMessages();
          window.PwaTtsUi.sync();
          window.__ttsAllowed = false;
        }, adapter);

        const readBtn = page.locator(`[data-pwa-speak="reply-${adapter}"]`);
        if (await readBtn.isVisible()) await readBtn.click();
        else {
          await readBtn.locator('..').locator('.msg-action-more').click();
          await page.locator('.msg-action-sheet-item').filter({ hasText: '朗读' }).click();
        }
        await page.waitForFunction(() => window.PwaTtsUi.controller.getState().phase === 'blocked');
        const req = ttsCalls.at(-1);
        assert.equal(req.provider, 'azure');
        assert.equal(req.fallback, false);
        assert.equal(req.featureTag, 'pwa_tts');
        assert.match(req.text, /可读正文 摘要，StackChan 与 Mobile Robot 在 showApp 后触发，见 文档/);
        assert.doesNotMatch(req.text, /privateCode|secretInline|const x|leakToEof|EXAMPLE\.TEST/i);

        // Verify stop/play pill buttons have distinct borders, non-matching backgrounds, SVG icons, touch height, and zero overflow across themes
        for (const theme of ['tech', 'business', 'playful']) {
          const btnCheck = await page.evaluate((targetTheme) => {
            document.documentElement.setAttribute('data-theme', targetTheme);
            const notice = document.querySelector('.pwa-tts-notice');
            const hostBg = getComputedStyle(notice.parentElement).backgroundColor;
            const stop = document.getElementById('pwa-tts-stop');
            const play = document.getElementById('pwa-tts-play');
            const sStyle = getComputedStyle(stop);
            const pStyle = getComputedStyle(play);
            const nStyle = getComputedStyle(notice);
            return {
              overflow: document.documentElement.scrollWidth > window.innerWidth,
              noticeDistinct: nStyle.backgroundColor !== hostBg && parseFloat(nStyle.borderTopWidth) >= 1,
              stopDistinct: sStyle.backgroundColor !== hostBg && sStyle.backgroundColor !== nStyle.backgroundColor && parseFloat(sStyle.borderTopWidth) >= 1 && stop.querySelectorAll('svg').length === 1 && stop.getBoundingClientRect().height >= 34,
              playDistinct: pStyle.backgroundColor !== hostBg && pStyle.backgroundColor !== nStyle.backgroundColor && parseFloat(pStyle.borderTopWidth) >= 1 && play.querySelectorAll('svg').length === 1 && play.getBoundingClientRect().height >= 34,
            };
          }, theme);
          assert.deepEqual(btnCheck, { overflow: false, noticeDistinct: true, stopDistinct: true, playDistinct: true }, `TTS bar contrast/bounds at ${width}px/${theme}`);
        }
        await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'tech'));

        await page.locator('#pwa-tts-play').click();
        await page.waitForFunction(() => window.PwaTtsUi.controller.getState().phase === 'playing');
        await page.locator('#pwa-tts-stop').click();
        assert.equal(await page.evaluate(() => window.PwaTtsUi.controller.getState().phase), 'idle');

        // Opt-in auto-read: must skip syncingSessionState and viewingOlder/return-to-latest, then read only truly new reply
        const countBefore = ttsCalls.length;
        await page.locator('#composer-more-btn').click();
        await page.locator('#pwa-tts-auto').click();
        await page.locator('#composer-more-btn').click();
        await page.evaluate(() => {
          const app = window.uxFixture;
          app.state.syncingSessionState = true;
          app.state.messages.push({ messageId: 'sync-hist', role: 'assistant', turnId: 'sync-t', content: '同步中到达的历史消息。' });
          app.renderMessages();
          app.state.syncingSessionState = false;
          app.state.messagePaging = { viewingOlder: true };
          const latestSaved = [...app.state.messages];
          app.state.messages = [{ messageId: 'older-1', role: 'assistant', turnId: 'old-t', content: '更早历史消息。' }];
          app.renderMessages();
          app.state.messagePaging = { viewingOlder: false };
          app.state.messages = latestSaved;
          app.renderMessages();
        });
        assert.equal(ttsCalls.length, countBefore, 'syncing and pagination return-to-latest must never auto-read history');

        await page.evaluate((adapterType) => {
          const app = window.uxFixture;
          app.state.messages.push({ messageId: `fresh-${adapterType}`, role: 'assistant', turnId: `fresh-t-${adapterType}`, content: '刚刚到达的新回复。' });
          app.renderMessages();
        }, adapter);
        await page.waitForFunction(() => window.PwaTtsUi.controller.getState().phase === 'playing');
        assert.equal(ttsCalls.length, countBefore + 1);
        await page.evaluate(() => {
          window.dispatchEvent(new Event('pagehide'));
          window.PwaTtsUi.controller.setAutoRead(false);
        });
        assert.equal(await page.evaluate(() => window.PwaTtsUi.controller.getState().phase), 'idle');

        const layout = await page.evaluate(() => {
          const input = document.getElementById('prompt-input');
          const toolbar = document.querySelector('.composer-toolbar');
          return {
            overflow: document.documentElement.scrollWidth > innerWidth,
            inputAboveToolbar: input.getBoundingClientRect().bottom <= toolbar.getBoundingClientRect().top + 1,
          };
        });
        assert.equal(layout.overflow, false, `no horizontal overflow at ${width}px (${adapter})`);
        assert.equal(layout.inputAboveToolbar, true, `textarea stays above toolbar at ${width}px (${adapter})`);
      }

      // Readonly watch view (hidden composer): reply button & overflow menu reflect Play / Stop dynamically
      await page.evaluate(renderLocalState, 'readonly');
      await page.evaluate(() => { window.__ttsAllowed = false; window.PwaTtsUi.sync(); });
      const watchBtn = page.locator('[data-pwa-speak="two"]');
      await watchBtn.click();
      await page.waitForFunction(() => window.PwaTtsUi.controller.getState().phase === 'blocked');
      assert.equal(await watchBtn.getAttribute('aria-label'), '播放语音');
      if (width <= 390) {
        const watchMore = watchBtn.locator('..').locator('.msg-action-more');
        await watchMore.click();
        const menuTitles = await page.locator('.msg-action-sheet-item-title, .msg-more-popover-title').allTextContents();
        assert.ok(menuTitles.includes('播放语音'), `overflow menu must expose live Play label while blocked at ${width}px, got: ${JSON.stringify(menuTitles)}`);
        await page.keyboard.press('Escape');
      }
      await watchBtn.click();
      await page.waitForFunction(() => window.PwaTtsUi.controller.getState().phase === 'playing');
      assert.equal(await watchBtn.getAttribute('aria-label'), '停止语音');

      // Switching to a non-chat pane WITH { skipRender: true } (like DeviceControlUi.open / Game Room) must cancel playback
      // AND suppress background autoRead for incoming chat replies until returning to 'chat'
      const callsBeforePane = ttsCalls.length;
      await page.evaluate(() => {
        window.PwaTtsUi.controller.setAutoRead(true);
        window.HubWorkspaceShell?.activatePane?.('device', { skipRender: true });
      });
      assert.equal(await page.evaluate(() => window.PwaTtsUi.controller.getState().phase), 'idle');
      await page.evaluate(() => {
        const app = window.uxFixture;
        app.state.messages.push({ messageId: 'bg-while-device', role: 'assistant', turnId: 'bg-dev-t', content: '后台外设页到达的新回复。' });
        app.renderMessages();
      });
      assert.equal(ttsCalls.length, callsBeforePane, 'must not auto-read hidden chat replies while on a non-chat pane');
      await page.evaluate(() => {
        window.HubWorkspaceShell?.activatePane?.('chat', { skipRender: true });
      });
      assert.equal(ttsCalls.length, callsBeforePane, 'returning to chat must not replay messages that arrived while away');

      // visibilitychange: hidden=true disables #pwa-tts-auto and baselines background replies;
      // returning visible (hidden=false) re-enables #pwa-tts-auto via sync(), skips replaying the
      // background reply, and auto-reads the next live visible reply.
      const callsBeforeVis = ttsCalls.length;
      await page.evaluate(() => {
        const app = window.uxFixture;
        app.state.activeSessionId = 'chat';
        app.state.resumingVisibility = true;
        window.PwaTtsUi.controller.setAutoRead(true);
        window.__mockDocHidden = true;
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => Boolean(window.__mockDocHidden) });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      assert.equal(await page.locator('#pwa-tts-auto').isDisabled(), true, 'hidden tab must disable auto-read toggle');
      await page.evaluate(() => {
        const app = window.uxFixture;
        app.state.messages.push({ messageId: 'bg-while-hidden', role: 'assistant', turnId: 'bg-hid-t', content: '后台标签页期间到达的回复。' });
        app.renderMessages();
      });
      assert.equal(ttsCalls.length, callsBeforeVis, 'must not auto-read while tab is hidden');
      await page.evaluate(() => {
        window.__mockDocHidden = false;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      assert.equal(await page.locator('#pwa-tts-auto').isDisabled(), false, 'returning visible must re-enable #pwa-tts-auto immediately');
      assert.equal(ttsCalls.length, callsBeforeVis, 'returning visible must not replay background reply');
      await page.evaluate(() => {
        const app = window.uxFixture;
        app.state.messages.push({ messageId: 'live-after-visible', role: 'assistant', turnId: 'live-vis-t', content: '切回前台后新到达的回复。' });
        app.renderMessages();
      });
      await page.waitForFunction(() => window.PwaTtsUi.controller.getState().phase === 'playing');
      assert.equal(ttsCalls.length, callsBeforeVis + 1, 'next live reply after returning visible must auto-read');
      await page.evaluate(() => {
        delete document.hidden;
        window.uxFixture.state.resumingVisibility = false;
        window.PwaTtsUi.cancel();
      });

      await page.evaluate(() => {
        window.uxFixture.showLogin(false);
        window.uxFixture.showApp();
        window.PwaTtsUi.sync();
      });
      assert.equal(await page.evaluate(() => window.PwaTtsUi.controller.getState().autoRead), false);
      assert.deepEqual(f.browserErrors, { console: [], requestfailed: [], http: [] });
    } finally { await f.close(); }
  }
});

async function setupFixture(context, profileId = PROFILE_ID, multiHost = false, deviceLoginConfigured = true, remote = false,
  login = LOGIN) {
  const page = await context.newPage();
  await page.clock.install();
  const errors = [], calls = [];
  const browserErrors = { console: [], requestfailed: [], http: [] };
  let state = 'code_ready', failure = false, verificationUri = 'https://github.com/login/device', expiryMs = 60000;
  let deviceCode = 'ABCD-1234';
  let cancelFailures = 0, pendingCancellations = 0;
  let busyResponse = null, uncertainDispatch = false;
  const operations = new Map(), hostStates = new Map(), profiles = new Map(), machineNames = new Map();
  let bindings = {}, oauthClientId = '', machineConfig = null;
  const oauthStatus = () => ({ oauthClientId, hubDeviceLoginConfigured: Boolean(oauthClientId),
    oauthClientIdSource: oauthClientId ? 'hub_config' : '' });
  const hosts = multiHost ? ['Dev PC', 'Home DSH', ' HOST-2 '] : ['Dev PC'];
  profiles.set('host-0', { [profileId]: { profileId, status: 'auth_required', host: 'github.com' } });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') browserErrors.console.push(message.text()); });
  page.on('requestfailed', (request) => browserErrors.requestfailed.push([request.url(), request.failure()?.errorText]));
  page.on('response', (response) => { if (response.status() >= 400) browserErrors.http.push([response.url(), response.status()]); });
  await page.route((url) => url.origin === new URL(site.url).origin && url.pathname === '/app.js', async (route) => {
    const response = await route.fetch();
    const text = await response.text();
    assert.ok(text.includes('window.uxFixture = {'));
    await route.fulfill({ response, body: text.replaceAll('window.uxFixture = {',
      'window.uxFixture = {handleHubEvent,loadMessages,selectSession,refreshMcpSettings,sendMcpReconnect,sendApprovalDecision,sendQuestionAnswer,openDispatchModal,renderSuperMasterHostSelect,openMcpSettingsModal,openRoomMemberModal,buildRoomParticipantCard,') });
  });
  await page.route('**/api/**', (route) => {
    calls.push({ path: new URL(route.request().url()).pathname, method: route.request().method(), body: route.request().postDataJSON() });
    return route.fulfill({ contentType: 'application/json',
      body: JSON.stringify({ agents: [], hosts: [], members: [], bindings: {} }) });
  });
  await page.route('**/api/github-auth/**', async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname, body = request.postDataJSON();
    const match = path.match(/\/hosts\/([^/]+)/);
    const machine = machineConfig?.machineGroups.find(({ machineGroupId }) => path.includes(`/machines/${machineGroupId}/`));
    const targetHostId = match?.[1] || (path.endsWith('/login') ? machine?.loginHostId : machine?.representativeHostId);
    calls.push({ path, method: request.method(), body });
    let response = {}, status = 200;
    if (path.endsWith('/config')) response = { bindings, ...oauthStatus(), hosts: hosts.map((displayName, index) => {
      const hostId = `host-${index}`;
      const personalBindings = Object.values(profiles.get(hostId) || {})
        .filter((item) => item.status === 'authenticated').map(({ login, profileId }) => ({ repo: `${login}/*`, profileId }));
      const membership = machineConfig?.machineGroups.find((group) => group.hosts.some((host) => host.hostId === hostId));
      return { hostId, displayName, machine: machineNames.get(hostId), online: index !== 2, personalBindings,
        ...(membership ? { machineGroupId: membership.machineGroupId, deviceLoginClientId: oauthClientId } : {}),
        githubAuth: { cliAvailable: true, deviceLoginConfigured, supportsRemoteClientId: remote && index !== 1,
          profiles: Object.values(profiles.get(hostId) || {}) } };
    }), ...machineConfig };
    else if (path.endsWith('/bindings')) { bindings = body.bindings; response = { bindings }; }
    else if (path.endsWith('/personal-binding')) {
      const item = profiles.get(match[1])?.[body.profileId];
      if (item?.status !== 'authenticated' || body.repo !== `${item.login}/*` || Object.hasOwn(bindings, body.repo)) {
        status = 409;
        response = { error: 'personal_binding_unavailable' };
      } else {
        bindings = { ...bindings, [body.repo]: { profileId: body.profileId, personal: true } };
        response = { bindings };
      }
    }
    else if (path.endsWith('/oauth-client')) { oauthClientId = body.oauthClientId; response = oauthStatus(); }
    else if (path.endsWith('/cancel')) {
      if (multiHost) hostStates.set(targetHostId, 'cancelled');
      else state = 'cancelled';
      status = cancelFailures > 0 ? 503 : 202;
      if (cancelFailures > 0) { cancelFailures--; response = { error: 'cancel_dispatch_failed' }; }
      else if (pendingCancellations > 0) { pendingCancellations--; response = { cancelDelivered: false }; }
      else { busyResponse = null; response = { cancelRequested: true, cancelDelivered: true,
        ...(uncertainDispatch ? { awaitingHostCompletion: true } : {}) }; }
    }
    else if (request.method() === 'POST') {
      if (busyResponse) {
        const payload = typeof busyResponse === 'function' ? await busyResponse(await page.evaluate(() => Date.now()), targetHostId, body) : busyResponse;
        status = payload.error === 'dispatch_failed' ? 503 : 409;
        uncertainDispatch = status === 503;
        if (payload.activeOperation?.operationId && !operations.has(payload.activeOperation.operationId)) {
          operations.set(payload.activeOperation.operationId, {
            operationId: payload.activeOperation.operationId,
            hostId: targetHostId,
            profileId: body.profileId,
            action: payload.activeOperation.action || body.action || 'login',
          });
        }
        response = payload;
      } else {
        status = failure ? 503 : 202;
        const operationId = `12345678-1234-1234-1234-${String(operations.size + 1).padStart(12, '0')}`;
        operations.set(operationId, { operationId, hostId: targetHostId, profileId: body.profileId, action: body.action || 'login',
          ...(machine ? { machineGroupId: machine.machineGroupId, representativeHostId: targetHostId } : {}) });
        response = failure ? { error: 'dispatch_failed' }
          : { operationId, expiresAt: new Date(await page.evaluate(() => Date.now()) + expiryMs).toISOString() };
      }
    } else {
      const { action, ...operation } = operations.get(path.split('/').at(-1));
      const current = hostStates.get(operation.hostId) || state;
      response = { ...operation, status: current, expiresAt: new Date(Date.now() + 60000).toISOString(),
        ...(current === 'code_ready' ? { userCode: operation.hostId === 'host-1' ? 'EFGH-5678' : deviceCode, verificationUri } : {}) };
      if (current === 'succeeded') {
        const signedIn = action !== 'logout';
        const profile = { profileId: operation.profileId, status: signedIn ? 'authenticated' : 'auth_required',
          login: signedIn ? login : '', host: 'github.com' };
        profiles.set(operation.hostId, { ...profiles.get(operation.hostId), [operation.profileId]: profile });
        response.profile = profile;
      }
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(response) });
  });
  await page.goto(site.url);
  page.setDefaultTimeout(10000);
  await page.evaluate(renderLocalState, 'idle');
  await page.evaluate(() => { window.uxFixture.state.member.role = 'owner'; });
  return { page, calls, errors, browserErrors, site, setState: (value, hostId) => { if (hostId) hostStates.set(hostId, value); else state = value; },
    setProfile: (value, hostId = 'host-0') => { profiles.set(hostId, { [profileId]: { profileId, host: 'github.com', ...value } }); },
    setMachineName: (hostId, value) => { machineNames.set(hostId, value); },
    setMachineConfig: (value) => { machineConfig = value; },
    setDeviceLoginConfigured: (value) => { deviceLoginConfigured = value; },
    setOauthClientId: (value) => { oauthClientId = value; },
    setUri: (value) => { verificationUri = value; }, setExpiry: (value) => { expiryMs = value; },
    setCode: (value) => { deviceCode = value; },
    failCancel: (count) => { cancelFailures = count; },
    deferCancel: (count) => { pendingCancellations = count; },
    setBusy: (value) => { busyResponse = value; },
    fail: () => { failure = true; },
    close: async () => { await context.close(); assert.deepEqual(errors, []); } };
}

test('one auth card per machine, legacy card fallback, and advisory OAuth warnings at the exact Rule #1 threshold', async () => {
  await Promise.all([360, 390, 1280].map(async (width) => {
    const f = await fixture(width, PROFILE_ID, true), { page } = f;
    try {
      const now = Date.now();
      await page.clock.setFixedTime(now);
      const clientId = 'Iv1.exampleApp', machineGroupId = `mg_${'4'.repeat(32)}`;
      const group = { machineGroupId, hosts: [{ hostId: 'host-0' }, { hostId: 'host-1' }],
        representativeHostId: 'host-0', loginHostId: 'host-1', profiles: [{ profileId: PROFILE_ID, status: 'partial_mismatch' }] };
      const prior = new Date(now - 60000).toISOString();
      const latest = new Date(now - 20000).toISOString();
      f.setOauthClientId(clientId);
      f.setProfile({ status: 'authenticated', login: LOGIN, tokenFingerprint: 'abc123ab' }, 'host-1');
      f.setMachineConfig({ machineGroups: [group], oauthSlotSummary: { limit: 10, unknownMachineCount: 1, clients: [{
        clientId, machineCount: 8, atRisk: true, lastLoginCompletedAt: latest, recentLogins: [
          { machineGroupId, completedAt: latest }, { hostId: 'a-different-machine', completedAt: prior },
        ],
      }] } });
      await page.evaluate(() => document.getElementById('devices-btn').click());
      await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
      const panel = page.locator('#github-auth-panel'), cards = panel.locator('.azure-host');
      await panel.getByText('已授权 8 / 10 台物理机', { exact: false }).waitFor();
      assert.equal(await cards.count(), 2);
      const card = cards.first();
      await card.getByRole('heading', { name: '机器组 (2 个 Agent)' }).waitFor();
      await card.getByText('同机节点状态不一致').waitFor();
      await card.getByRole('list', { name: 'Agent' }).getByText('Home DSH', { exact: true }).waitFor();
      await card.getByText('fp:abc123ab').waitFor();
      assert.equal(await card.getByRole('button', { name: '刷新', exact: true }).count(), 1);
      assert.equal(await card.getByRole('button', { name: '退出登录', exact: true }).count(), 1);
      assert.equal(await card.evaluate((el) => el.scrollWidth <= el.clientWidth), true, `${width}px auth card overflow`);
      await panel.getByText(/接近 GitHub OAuth 的 10 令牌上限/).waitFor();
      assert.match(await cards.last().innerText(), /HOST-2/);

      const add = card.getByRole('button', { name: '+ 添加账号' });
      const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
      const warning = dialog.getByText(/已超过 60 秒/);
      await add.click();
      assert.equal(await warning.count(), 0, 'exactly 60 seconds is outside the warning condition');
      await dialog.getByRole('button', { name: '关闭' }).click();
      await page.clock.setFixedTime(now + 1);
      await add.click();
      await warning.waitFor();
      await dialog.getByLabel('账号 profile').fill(PROFILE_ID);
      await dialog.getByRole('button', { name: '开始设备码登录' }).click();
      await dialog.getByText('EFGH-5678', { exact: true }).waitFor();
      const login = f.calls.filter(({ path }) => path.endsWith('/login'));
      assert.deepEqual(login.map(({ path }) => path), [`/api/github-auth/machines/${machineGroupId}/login`]);
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await dialog.getByText('已取消', { exact: true }).waitFor();
      assert.ok(f.calls.some(({ path }) => path.startsWith(`/api/github-auth/machines/${machineGroupId}/operations/`) && path.endsWith('/cancel')));
    } finally { await f.close(); }
  }));
});

test('machine title survives representative rotation and agents share token pills with recoveries in the log', async () => {
  await Promise.all([360, 390, 1280].map(async (width) => {
    const f = await fixture(width, PROFILE_ID, true), { page } = f;
    try {
      const now = await page.evaluate(() => Date.now());
      const ts = new Date(now - 60000).toISOString();
      const token = { status: 'authenticated', login: LOGIN, checkedAt: ts, tokenFingerprint: 'abc123ab',
        tokenExpiresAt: new Date(now + 25 * 60000).toISOString(), lastRefreshedAt: ts };
      f.setProfile({ ...token, consecutiveFailures: 0, lastFailureReason: 'github_etimedout', lastHttpStatus: 503,
        recentEvents: [{ ts, event: 'probe_error', reason: 'github_etimedout', httpStatus: 503 }] });
      f.setProfile(token, 'host-1');
      const machineGroupId = `mg_${'2'.repeat(32)}`;
      const group = { machineGroupId, machineName: 'home-tower', hosts: [{ hostId: 'host-0' }, { hostId: 'host-1' }],
        representativeHostId: 'host-0', loginHostId: 'host-0', profiles: [{ profileId: PROFILE_ID, status: 'authorized' }] };
      f.setMachineConfig({ machineGroups: [group] });
      await page.evaluate(() => document.getElementById('devices-btn').click());
      await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
      const panel = page.locator('#github-auth-panel');
      const card = panel.getByRole('region', { name: 'home-tower' });
      const title = card.getByRole('heading', { name: 'home-tower', exact: true });
      await title.waitFor();
      assert.match(await title.getAttribute('title'), /home-tower.*Dev PC.*Home DSH/s);
      await card.getByText('在线 · 2 个 Agent · GitHub CLI 可用', { exact: true }).waitFor();
      assert.equal(await card.getByText(/同机节点：/).count(), 0);
      const account = card.locator('.azure-profile');
      await account.getByRole('heading', { name: PROFILE_ID, exact: true }).waitFor();
      await account.getByText(SIGNED_IN, { exact: true }).waitFor();
      const add = card.getByRole('button', { name: '+ 添加账号' });
      assert.equal(await add.getAttribute('aria-describedby'), await title.getAttribute('id'));
      const agents = account.getByRole('list', { name: 'Agent' });
      const copilot = agents.getByRole('listitem').filter({ hasText: 'Dev PC' });
      const dsh = agents.getByRole('listitem').filter({ hasText: 'Home DSH' });
      await copilot.getByText('host-0', { exact: true }).waitFor();
      await dsh.getByText('host-1', { exact: true }).waitFor();
      assert.equal(await agents.getByText('已同步', { exact: true }).count(), 2);
      for (const pill of ['25 分钟后过期', /^刷新于 /, 'fp:abc123ab']) {
        assert.equal(await account.getByText(pill, { exact: true }).count(), 1);
        assert.equal(await agents.getByText(pill, { exact: true }).count(), 0);
      }
      assert.equal(await account.getByText(/最近异常/).count(), 0);
      assert.equal(await account.getByText('HTTP 503', { exact: true }).count(), 0);
      const timeline = copilot.locator('details');
      assert.equal(await timeline.locator('ol').isVisible(), false);
      const screenshots = process.env.GITHUB_SCREENSHOT_DIR;
      if (screenshots) await card.screenshot({ path: path.join(screenshots, `auth-${width}-collapsed.png`) });
      await timeline.locator('summary').click();
      await timeline.getByText(/探测异常 · 请求超时 · HTTP 503/).waitFor();
      if (screenshots) await card.screenshot({ path: path.join(screenshots, `auth-${width}-expanded.png`) });

      group.representativeHostId = group.loginHostId = 'host-1';
      f.setProfile({ ...token, tokenExpiresAt: new Date(now + 10 * 60000).toISOString() }, 'host-1');
      await panel.getByRole('button', { name: '刷新视图' }).click();
      await dsh.getByText('状态不一致', { exact: true }).waitFor();
      await dsh.getByText('10 分钟后过期', { exact: true }).waitFor();
      assert.equal(await copilot.getByText('fp:abc123ab', { exact: true }).count(), 0);
      assert.equal(await timeline.locator('ol').isVisible(), true);
      await title.waitFor();
      for (const box of [card, account, agents]) {
        assert.equal(await box.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true, `${width}px auth overflow`);
      }
      await add.click();
      const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
      await dialog.getByText('home-tower', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '关闭' }).click();
      assert.deepEqual(f.browserErrors, { console: [], requestfailed: [], http: [] });
    } finally { await f.close(); }
  }));
});

test('grouped chat, settings and an open dialog explain unavailable login without enabling it', async () => {
  const f = await fixture(390, PROFILE_ID, true), { page } = f;
  const machineGroupId = `mg_${'8'.repeat(32)}`;
  const setConfig = ({ loginHostId = null, online = true, client = false, ...githubAuth } = {}) => {
    const hosts = ['host-0', 'host-1'].map((hostId) => ({ hostId, machineGroupId, online, githubAuth }));
    f.setMachineConfig({ hosts, machineGroups: [{ machineGroupId, hosts, representativeHostId: null, loginHostId, profiles: [] }],
      hubDeviceLoginConfigured: client });
  };
  try {
    setConfig({ loginHostId: 'host-1', deviceLoginConfigured: true });
    await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
    await page.evaluate(() => document.getElementById('devices-btn').click());
    await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
    const panel = page.locator('#github-auth-panel'), chat = page.locator('#messages .github-auth-card');
    const login = chat.getByRole('button', { name: '登录 GitHub' });
    const add = panel.getByRole('button', { name: '+ 添加账号' });
    await add.click();
    const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
    const submit = dialog.getByRole('button', { name: '开始设备码登录' });
    for (const [config, hint] of [
      [{}, /请先在 GitHub 多账号治理中配置/],
      [{ client: true }, /等待适配器热更新/],
      [{ client: true, deviceLoginConfigured: true }, /暂无可用的登录节点/],
      [{ client: true, cliUpgradeRequired: true, cliVersion: '2.71.2' }, /宿主机 GitHub CLI 版本过旧.*2\.71\.2/],
      [{ online: false }, /宿主离线，恢复在线后可重试/],
    ]) {
      setConfig(config);
      await panel.getByRole('button', { name: '刷新视图' }).evaluate((el) => el.click());
      await dialog.getByText(hint).waitFor();
      await chat.getByText(hint).waitFor({ state: 'attached' });
      await panel.getByText(hint).waitFor({ state: 'attached' });
      assert.equal(await submit.isDisabled(), true);
      assert.equal(await login.isDisabled(), true);
      assert.equal(await add.isDisabled(), true);
    }
    assert.equal(f.calls.filter(({ path }) => path.endsWith('/login')).length, 0);
  } finally { await f.close(); }
});

test('group auth_required overrides offline login evidence while preserving its diagnostic history', async () => {
  const f = await fixture(390, PROFILE_ID, true), { page } = f;
  try {
    const machineGroupId = `mg_${'9'.repeat(32)}`;
    f.setProfile({ status: 'authenticated', login: LOGIN, recentEvents: [{
      event: 'login_succeeded', ts: new Date().toISOString(),
    }] }, 'host-2');
    f.setMachineConfig({ machineGroups: [{ machineGroupId, hosts: [{ hostId: 'host-1' }, { hostId: 'host-2' }],
      representativeHostId: 'host-1', loginHostId: 'host-1', profiles: [{ profileId: PROFILE_ID, status: 'auth_required' }] }] });
    await page.evaluate(() => document.getElementById('devices-btn').click());
    await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
    const row = page.locator('#github-auth-panel .azure-host').first().locator('.azure-profile');
    const status = row.locator(':scope > .auth-profile-info .auth-status').first();
    await status.waitFor();
    assert.equal(await status.textContent(), '未登录');
    assert.equal(await status.getAttribute('data-state'), null);
    await row.getByText('离线（历史状态）', { exact: true }).waitFor();
    await row.getByRole('list', { name: 'Agent' }).getByText('Home DSH', { exact: true }).waitFor();
    await row.locator('details > summary').click();
    await row.getByText('已保存登录凭据', { exact: true }).waitFor();
    await row.getByRole('button', { name: '登录', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
    await dialog.getByText('EFGH-5678', { exact: true }).waitFor();
    const login = f.calls.find(({ path }) => path.endsWith('/login'));
    assert.deepEqual(login.body, { profileId: PROFILE_ID });
  } finally { await f.close(); }
});

test('an uncertain start exposes cancellation immediately without another login request', async () => {
  const f = await fixture(390, PROFILE_ID, true), { page } = f;
  try {
    const machineGroupId = `mg_${'7'.repeat(32)}`;
    f.setMachineConfig({ machineGroups: [{ machineGroupId, hosts: [{ hostId: 'host-0' }, { hostId: 'host-1' }],
      representativeHostId: 'host-0', loginHostId: 'host-0', profiles: [] }] });
    f.setBusy((now) => ({ error: 'dispatch_failed', activeOperation: {
      operationId: '12345678-1234-1234-1234-000000000022', expiresAt: new Date(now + 60000).toISOString(),
      action: 'login', status: 'pending', representativeHostId: 'host-0',
    } }));
    await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
    const chat = page.locator('#messages .github-auth-card');
    await chat.getByRole('button', { name: '登录 GitHub' }).click();
    await chat.getByText(/无法确认认证请求是否送达/).waitFor();
    await chat.getByRole('button', { name: '取消原操作' }).click();
    await chat.getByText(/待宿主确认后可重试/).waitFor();
    assert.equal(f.calls.filter(({ path }) => path.endsWith('/login')).length, 1);
    assert.equal(f.calls.filter(({ path }) => path.endsWith('/cancel')).length, 1);
  } finally { await f.close(); }
});

test('GitHub settings show per-profile lifecycle pills and an expandable 401 timeline without overflow', async () => {
  await Promise.all([360, 390, 1280].map(async (width) => {
    const f = await fixture(width, PROFILE_ID, true), { page } = f;
    try {
      const now = await page.evaluate(() => Date.now());
      const ts = new Date(now - 1000).toISOString();
      f.setMachineName('host-0', 'dev-workstation');
      f.setProfile({ status: 'auth_required', tokenExpiresAt: new Date(now + 25 * 60000).toISOString(),
        lastRefreshedAt: ts, lastFailureReason: 'github_unauthorized', lastHttpStatus: 401,
        tokenFingerprint: 'abc123ab', consecutiveFailures: 2,
        recentEvents: [
          { ts, event: 'refresh_succeeded', tokenFingerprint: 'abc123ab', hostId: 'host-0' },
          { ts, event: 'probe_transition', status: 'auth_required', reason: 'github_unauthorized',
            httpStatus: 401, tokenFingerprint: 'abc123ab', hostId: 'sibling-host-with-a-long-label' },
        ] });
      await page.evaluate(() => document.getElementById('devices-btn').click());
      await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
      const card = page.locator('#github-auth-panel').getByRole('region', { name: 'dev-workstation' });
      await card.getByRole('heading', { name: 'dev-workstation' }).waitFor();
      const row = card.locator('.azure-profile');
      await row.getByText('25 分钟后过期', { exact: true }).waitFor();
      await row.getByText(/刷新于/).waitFor();
      await row.getByText('最近异常：凭据被拒绝', { exact: true }).waitFor();
      await row.getByText('连续异常 2 次', { exact: true }).waitFor();
      const timeline = row.locator('details');
      assert.equal(await timeline.locator('ol').isVisible(), false);
      await timeline.locator('summary').click();
      const latest = timeline.locator('li').first();
      assert.match(await latest.innerText(), /状态变化.*未登录.*凭据被拒绝.*HTTP 401.*fp:abc123ab.*sibling-host/);
      assert.equal(await latest.locator('time').getAttribute('datetime'), ts);
      assert.match(await timeline.locator('li').last().innerText(), /已刷新令牌/);
      assert.equal(await row.evaluate((el) => el.scrollWidth <= el.clientWidth), true, `${width}px auth diagnostics overflow`);
      assert.ok(await timeline.locator('summary').evaluate((el) => el.getBoundingClientRect().height >= 36));
    } finally { await f.close(); }
  }));
});

test('global Client ID settings refresh both login surfaces and keep legacy/offline nodes disabled', async () => {
  await Promise.all([360, 390, 1280].map(async (width) => {
      const f = await fixture(width, PROFILE_ID, true, false, true), { page } = f;
      try {
        await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
        const chatLogin = page.locator('#messages .github-auth-card').getByRole('button', { name: '登录 GitHub', exact: true });
        await chatLogin.waitFor();
        assert.equal(await chatLogin.isDisabled(), true);
        await page.evaluate(() => document.getElementById('devices-btn').click());
        await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
        const panel = page.locator('#github-auth-panel');
        const hosts = panel.locator('.azure-host');
        const field = panel.getByLabel('全局 GitHub OAuth App Client ID（一次配置、全节点通用）');
        const save = panel.getByRole('button', { name: '保存 Client ID' });
        const add = hosts.getByRole('button', { name: '+ 添加账号' });
        assert.equal(await add.nth(0).isDisabled(), true);
        await field.fill('ghp_fixture');
        await save.click();
        assert.equal(f.calls.filter(({ path }) => path.endsWith('/oauth-client')).length, 0);
        await field.fill('Ov23liExample');
        await save.click();
        // The badge updates before the settings reload refreshes both login surfaces.
        await panel.getByText('Client ID 已保存', { exact: true }).waitFor();
        await panel.getByText('已配置 · 网页设置', { exact: true }).waitFor();
        assert.equal(await chatLogin.isEnabled(), true);
        assert.equal(await add.nth(0).isEnabled(), true);
        assert.equal(await add.nth(1).isDisabled(), true);
        assert.equal(await add.nth(2).isDisabled(), true);
        await hosts.nth(1).getByText(/等待适配器热更新/).waitFor();
        const visibleOverflow = await field.evaluate((element) => {
          const bounds = element.closest('form').getBoundingClientRect();
          return [element, ...element.closest('form').querySelectorAll('button, a[href]')].some((control) => {
            const rect = control.getBoundingClientRect();
            return rect.left < bounds.left || rect.right > bounds.right || rect.height < 30;
          });
        });
        assert.equal(visibleOverflow, false, `${width}px global settings`);
        await panel.getByRole('button', { name: '清除 Client ID' }).click();
        await panel.getByText('已清除网页保存的 Client ID', { exact: true }).waitFor();
        await panel.getByText('未配置', { exact: true }).waitFor();
        assert.equal(await chatLogin.isDisabled(), true);
        assert.equal(await add.nth(0).isDisabled(), true);
        assert.deepEqual(f.calls.filter(({ path }) => path.endsWith('/oauth-client')).map(({ body }) => body),
          [{ oauthClientId: 'Ov23liExample' }, { oauthClientId: '' }]);
        assert.deepEqual(f.errors, []);
      } finally { await f.close(); }
  }));
});

test('settings show the saved Client ID when a chat card loaded it first', async () => {
  const f = await fixture(390, PROFILE_ID, false, false, true), { page } = f;
  try {
    f.setOauthClientId('Ov23liExample');
    await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
    await page.locator('.github-auth-card').getByRole('button', { name: '登录 GitHub', exact: true })
      .and(page.locator('button:enabled')).waitFor();
    await page.evaluate(() => document.getElementById('devices-btn').click());
    await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
    const panel = page.locator('#github-auth-panel');
    await panel.getByText('已配置 · 网页设置', { exact: true }).waitFor();
    assert.equal(await panel.getByLabel('全局 GitHub OAuth App Client ID（一次配置、全节点通用）').inputValue(), 'Ov23liExample');
  } finally { await f.close(); }
});

const advancePoll = (page) => page.clock.fastForward(2100);

describe('isolated GitHub browser contexts', { concurrency: 2 }, () => {
  test('Host controls in dispatch, Super Master, MCP and rooms do not add visible IDs', async () => {
    const f = await fixture(390), { page } = f;
    try {
      const identity = await page.evaluate(() => {
        const app = window.uxFixture;
        const host = app.state.hosts[0];
        app.openDispatchModal({ sourceSession: app.state.sessions[0], message: { content: 'Dispatch fixture' } });
        app.renderSuperMasterHostSelect({ hostId: host.hostId });
        app.openMcpSettingsModal();
        app.openRoomMemberModal(host.hostId);
        const roomCard = app.buildRoomParticipantCard(host.hostId, host);
        return [...[
          '.dispatch-target-row',
          '#sm-settings-host-select option:checked',
          '#sm-settings-host-hint',
          '#mcp-settings-host-badge',
          '#room-member-meta',
        ].map((selector) => document.querySelector(selector)), roomCard].map((el) => [el.title, el.textContent]);
      });
      for (const [title, visible] of identity) {
        assert.equal(title, 'Probe dsh (host-0)');
        assert.doesNotMatch(visible, /host-0/);
      }
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('GitHub on-demand card stays in the chat through code, copy, success and dismissal at 360/390/1280', async () => {
    for (const width of [360, 390, 1280]) {
      const f = await fixture(width), { page } = f;
      try {
        await page.evaluate((event) => {
          window.uxFixture.handleHubEvent(event);
          window.uxFixture.handleHubEvent(event);
        }, required);
        const card = page.locator('#messages .github-auth-card');
        await card.waitFor();
        assert.equal(await card.count(), 1);
        const subtitle = card.locator('.mcp-auth-card-subtitle');
        assert.equal(await subtitle.textContent(), `Dev PC · ${PROFILE_ID} · ${PROJECT_REPO}`);
        assert.match(await subtitle.getAttribute('title'), /host-0/);
        await card.getByRole('button', { name: '登录 GitHub', exact: true }).click();
        await card.locator('.github-device-code').waitFor();
        assert.equal(await card.locator('.github-device-code').textContent(), 'ABCD-1234');
        const link = card.getByRole('link', { name: '前往 GitHub 授权 ↗', exact: true });
        assert.equal(await link.getAttribute('href'), 'https://github.com/login/device');
        assert.equal(await link.getAttribute('target'), '_blank');
        assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
        await page.evaluate(() => {
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
            writeText: async (value) => { window.copiedGithubCode = value; },
          } });
        });
        await card.getByRole('button', { name: '复制代码', exact: true }).click();
        assert.equal(await page.evaluate(() => window.copiedGithubCode), 'ABCD-1234');
        await page.evaluate(() => {
          window.uxFixture.state.messages.push({ messageId: 'extra', role: 'assistant', content: 'Still working' });
          window.uxFixture.renderMessages();
        });
        assert.equal(await card.count(), 1);
        assert.equal(await card.locator('.github-device-code').textContent(), 'ABCD-1234');
        const metrics = await card.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return { overflow: document.documentElement.scrollWidth > innerWidth,
            escaped: [...element.querySelectorAll('button,a')].some((el) => {
              const rect = el.getBoundingClientRect();
              return rect.left < bounds.left || rect.right > bounds.right || rect.height < 32;
            }) };
        });
        assert.deepEqual(metrics, { overflow: false, escaped: false }, `${width}px`);
        if (process.env.GITHUB_SCREENSHOT_DIR) {
          await fs.mkdir(process.env.GITHUB_SCREENSHOT_DIR, { recursive: true });
          await page.screenshot({ path: path.join(process.env.GITHUB_SCREENSHOT_DIR, `github-device-${width}.png`), fullPage: true });
        }
        f.setState('succeeded');
        await advancePoll(page);
        await card.getByText(SIGNED_IN, { exact: true }).waitFor();
        assert.equal(await card.locator('.github-device-code').count(), 0);
        assert.equal(await card.getAttribute('data-status'), 'connected');
        assert.ok(f.calls.some((call) => call.path.endsWith('/config')), 'success synchronizes host state');
        assert.deepEqual(f.calls.find((call) => call.path.endsWith('/login')).body,
          { profileId: PROFILE_ID, sessionId: 'chat', repo: PROJECT_REPO });
        await card.getByRole('button', { name: '忽略', exact: true }).click();
        assert.equal(await card.count(), 0);
        assert.deepEqual(f.errors, []);
        assert.deepEqual(f.site.unexpected, []);
      } finally { await f.close(); }
    }
  });

  test('GitHub cards isolate background sessions, support cancel/retry and disappear for non-owners', async () => {
    const f = await fixture(360), { page } = f;
    try {
      await page.evaluate((event) => window.uxFixture.handleHubEvent({ ...event, sessionId: 'watch' }), required);
      assert.equal(await page.locator('.github-auth-card').count(), 0);
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
      const card = page.locator('#messages .github-auth-card');
      await card.getByRole('button', { name: '登录 GitHub', exact: true }).click();
      await card.locator('.github-device-code').waitFor();
      await card.getByRole('button', { name: '取消', exact: true }).click();
      await card.getByText('已取消', { exact: true }).waitFor();
      assert.equal(await card.locator('.github-device-code').count(), 0);
      f.fail();
      await card.getByRole('button', { name: '登录 GitHub', exact: true }).click();
      await card.getByText(/dispatch_failed/).waitFor();
      assert.equal(await card.getByRole('button', { name: '登录 GitHub', exact: true }).isEnabled(), true);
      await page.evaluate(() => { window.uxFixture.state.member.role = 'family'; window.uxFixture.renderMessages(); });
      assert.equal(await page.locator('.github-auth-card').count(), 0);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('Owner settings and session cards require device configuration without disabling profile refresh', async () => {
    for (const width of [360, 1280]) {
      const f = await fixture(width, PROFILE_ID, false, false), { page } = f;
      try {
        await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
        const card = page.locator('#messages .github-auth-card');
        await card.getByText(/配置已启用 Device Flow/).waitFor();
        const login = card.getByRole('button', { name: '登录 GitHub', exact: true });
        assert.equal(await login.isDisabled(), true);
        f.setDeviceLoginConfigured(true);
        await card.getByRole('button', { name: '刷新宿主状态', exact: true }).click();
        await page.waitForFunction(() => [...document.querySelectorAll('.github-auth-card button')]
          .some((button) => button.textContent === '登录 GitHub' && !button.disabled));
        f.setDeviceLoginConfigured(false);
        assert.equal(f.calls.filter((call) => call.path.endsWith('/login')).length, 0);
        await page.evaluate(() => document.getElementById('devices-btn').click());
        await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
        const host = page.locator('#github-auth-panel .azure-host');
        await host.getByText(/配置已启用 Device Flow/).waitFor();
        assert.equal(await host.getByRole('button', { name: '+ 添加账号', exact: true }).isDisabled(), true);
        assert.equal(await host.getByRole('button', { name: '登录', exact: true }).isDisabled(), true);
        assert.equal(await host.getByRole('button', { name: '刷新', exact: true }).isEnabled(), true);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        assert.deepEqual(f.errors, []);
      } finally { await f.close(); }
    }
  });

  test('Owner settings keep concurrent host logins out of the list and project success only to the matching host', async () => {
    const f = await fixture(360, PROFILE_ID, true), { page } = f;
    try {
      await page.evaluate(() => document.getElementById('devices-btn').click());
      await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
      const panel = page.locator('#github-auth-panel');
      await panel.getByText('GitHub 多账号治理', { exact: true }).waitFor();
      assert.equal(await panel.locator('.azure-host form').count(), 0, 'no persistent login forms under hosts');
      assert.equal(await panel.getByRole('button', { name: '+ 添加账号', exact: true }).count(), 3);
      const dev = panel.locator('.azure-host').filter({ has: page.getByRole('heading', { name: 'Dev PC' }) });
      const home = panel.locator('.azure-host').filter({ has: page.getByRole('heading', { name: 'Home DSH' }) });
      const offline = panel.locator('.azure-host').filter({ has: page.getByRole('heading', { name: 'HOST-2' }) });
      const head = dev.locator('.auth-host-head');
      assert.match(await head.getAttribute('title'), /host-0/);
      assert.equal(await head.locator('h5').getAttribute('title'), await head.getAttribute('title'));
      assert.doesNotMatch(await head.textContent(), /host-0/);
      assert.equal((await offline.locator('h5').getAttribute('title')).toLowerCase().split('host-2').length, 2);
      assert.equal(await offline.getByRole('button', { name: '+ 添加账号' }).isDisabled(), true);
      assert.equal(await page.locator('#azure-auth-panel').count(), 1);
      const suggestions = panel.locator('#github-binding-profile-options option');
      assert.deepEqual(await suggestions.allTextContents(), [PROFILE_ID]);
      await panel.getByLabel('仓库 owner/repo 或 owner/*').fill('example-org/*');
      await panel.getByLabel('绑定 profile').fill(PROFILE_ID);
      await panel.getByRole('button', { name: '添加绑定', exact: true }).click();
      await panel.getByText(`example-org/* → ${PROFILE_ID}`, { exact: true }).waitFor();
      assert.deepEqual(f.calls.find((call) => call.path.endsWith('/bindings')).body, { bindings: { 'example-org/*': { profileId: PROFILE_ID } } });
      const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
      await dev.getByRole('button', { name: '登录', exact: true }).click();
      assert.match(await dialog.getByText(`Dev PC · ${PROFILE_ID}`, { exact: true }).getAttribute('title'), /host-0/);
      await dialog.getByText('ABCD-1234', { exact: true }).waitFor();
      assert.deepEqual(f.calls.find((call) => call.path.endsWith('/login')).body, { profileId: PROFILE_ID });
      const link = dialog.getByRole('link', { name: '前往 GitHub 授权 ↗' });
      assert.equal(await link.getAttribute('href'), 'https://github.com/login/device');
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          writeText: async (value) => { window.copiedGithubCode = value; },
        } });
      });
      await dialog.getByRole('button', { name: '复制代码' }).click();
      assert.equal(await page.evaluate(() => window.copiedGithubCode), 'ABCD-1234');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      const resume = dev.getByRole('button', { name: '查看进行中的操作' });
      await page.waitForFunction(() => document.activeElement?.textContent === '查看进行中的操作');
      await home.getByRole('button', { name: '+ 添加账号' }).click();
      const newProfile = dialog.getByLabel('账号 profile');
      assert.equal(await newProfile.evaluate((el) => el === document.activeElement), true);
      await newProfile.fill('native');
      await dialog.getByRole('button', { name: '开始设备码登录' }).click();
      await dialog.getByText(/default\/native 不可远程修改/).waitFor();
      assert.equal(f.calls.filter((call) => call.path.endsWith('/login')).length, 1);
      await newProfile.fill(PROFILE_ID);
      await dialog.getByRole('button', { name: '开始设备码登录' }).click();
      await dialog.getByText(`Home DSH · ${PROFILE_ID}`, { exact: true }).waitFor();
      await dialog.getByText('EFGH-5678', { exact: true }).waitFor();
      assert.equal(await dialog.getByText('ABCD-1234', { exact: true }).count(), 0);
      f.setState('succeeded', 'host-1');
      await advancePoll(page);
      await dialog.getByText('操作成功', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '关闭' }).click();
      await home.getByText(SIGNED_IN, { exact: true }).waitFor();
      assert.equal(await dev.getByText(SIGNED_IN, { exact: true }).count(), 0);
      await resume.click();
      await dialog.getByText('ABCD-1234', { exact: true }).waitFor();
      f.setState('succeeded', 'host-0');
      await advancePoll(page);
      await dialog.getByText('操作成功', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '关闭' }).click();
      await dev.getByText(SIGNED_IN, { exact: true }).waitFor();
      assert.equal(await panel.getByText(`其他节点也登录了同名档位：${PROFILE_ID}`).count(), 2);
      assert.equal(await panel.locator('.mcp-auth-card, .github-device-code').count(), 0);
      assert.equal(await page.getByRole('button', { name: '忽略', exact: true }).count(), 0);
      f.setState('code_ready', 'host-0');
      await dev.getByRole('button', { name: '重新登录', exact: true }).click();
      await dialog.getByText('ABCD-1234', { exact: true }).waitFor();
      assert.deepEqual(f.calls.filter((call) => call.path.endsWith('/login')).at(-1).body, { profileId: PROFILE_ID, force: true });
      f.setState('succeeded', 'host-0');
      await advancePoll(page);
      await dialog.getByText('操作成功', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '关闭' }).click();
      await dev.getByRole('button', { name: '刷新', exact: true }).click();
      await dialog.getByText('操作成功', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '关闭' }).click();
      page.once('dialog', (dialog) => dialog.accept());
      await dev.getByRole('button', { name: '退出登录', exact: true }).click();
      await dialog.getByText('操作成功', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '关闭' }).click();
      await dev.locator('.azure-profile > .auth-profile-info').getByText('未登录', { exact: true }).waitFor();
      await home.getByText(SIGNED_IN, { exact: true }).waitFor();
      assert.deepEqual(f.calls.filter((call) => call.path.endsWith('/action')).map((call) => call.body),
        [{ profileId: PROFILE_ID, action: 'refresh' }, { profileId: PROFILE_ID, action: 'logout' }]);
      f.setState('code_ready', 'host-0');
      await dev.getByRole('button', { name: '登录', exact: true }).click();
      await dialog.getByText('ABCD-1234', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await dialog.getByText('已取消', { exact: true }).waitFor();
      assert.equal(await dialog.getByRole('link').count(), 0);
      await dialog.getByRole('button', { name: '关闭' }).click();
      assert.ok(f.calls.some((call) => call.path.startsWith('/api/github-auth/hosts/host-0/') && call.path.endsWith('/cancel')));
      assert.equal(await panel.locator('.mcp-auth-card').count(), 0);
      assert.deepEqual(f.errors, []);
      assert.deepEqual(f.site.unexpected, []);
    } finally { await f.close(); }
  });

  test('Owner can bind only the signed-in personal wildcard in one click at 360/390/1280', async () => {
    await Promise.all([360, 390, 1280].map(async (width) => {
      const login = width === 360 ? 'w'.repeat(39) : LOGIN;
      const repo = `${login}/*`;
      const f = await fixture(width, 'personal-slot', false, true, false, login), { page } = f;
      try {
        await page.evaluate(() => document.getElementById('devices-btn').click());
        await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
        const panel = page.locator('#github-auth-panel');
        const personal = panel.getByRole('button', { name: `一键绑定 ${repo}`, exact: true });
        await panel.getByText('暂无绑定', { exact: false }).waitFor();
        await panel.getByText(/owner\/repo.*优先.*owner\/\*/).first().waitFor();
        assert.equal(await personal.count(), 0);
        await panel.getByRole('button', { name: '登录', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
        await dialog.locator('.github-device-code').waitFor();
        f.setState('succeeded');
        await advancePoll(page);
        await dialog.getByText('操作成功', { exact: true }).waitFor();
        await dialog.getByRole('button', { name: '关闭' }).click();
        await personal.waitFor();
        assert.equal(await panel.getByRole('button', { name: /一键绑定/ }).count(), 1);
        assert.equal(f.calls.filter((call) => call.path.endsWith('/personal-binding')).length, 0, 'login alone writes no binding');
        assert.equal(await personal.evaluate((el) => {
          const button = el.getBoundingClientRect();
          const row = el.closest('.azure-profile');
          const bounds = row.getBoundingClientRect();
          return button.height >= 36 && button.left >= bounds.left && button.right <= bounds.right
            && el.scrollWidth <= el.clientWidth + 1
            && row.scrollWidth <= row.clientWidth + 1;
        }), true, `${width}px personal action stays within the card`);
        await personal.click();
        await panel.getByText(`${repo} → personal-slot`, { exact: false }).waitFor();
        await panel.getByText('已保存 1 条绑定', { exact: true }).waitFor();
        assert.equal(await personal.count(), 0);
        assert.deepEqual(f.calls.filter((call) => call.path.endsWith('/personal-binding')), [{
          path: '/api/github-auth/hosts/host-0/personal-binding', method: 'POST',
          body: { repo, profileId: 'personal-slot' },
        }]);
        await panel.getByLabel('仓库 owner/repo 或 owner/*').fill('example-org/repo');
        await panel.getByLabel('绑定 profile').fill('manual');
        await panel.getByRole('button', { name: '添加绑定', exact: true }).click();
        await panel.getByText('已保存 2 条绑定', { exact: true }).waitFor();
        assert.deepEqual(f.calls.find((call) => call.path.endsWith('/bindings')).body.bindings, {
          [repo]: { profileId: 'personal-slot', personal: true }, 'example-org/repo': { profileId: 'manual' },
        });
      } finally { await f.close(); }
    }));
  });

  test('Owner auth settings use bounded cards, compact forms and keyboard shortcuts in all themes', async () => {
    for (const width of [360, 390, 1280]) {
      const f = await fixture(width, `P${'a'.repeat(47)}`), { page } = f;
      try {
        await page.route('**/api/azure/config', (route) => route.fulfill({ json: {
          bindings: { [`owner/${'r'.repeat(100)}`]: { profileId: 'team' } },
          hosts: [
            { hostId: 'azure', displayName: 'LongAzureHost'.repeat(8), online: true, azureAuth: {
              cliAvailable: true, profiles: [
                { profileId: 'default', status: 'authenticated', user: `${'u'.repeat(70)}@example.com` },
                { profileId: 'team', status: 'auth_required' },
              ],
            } },
            { hostId: 'offline', displayName: 'Offline Azure', online: false },
          ],
        } }));
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const subtabs = page.getByRole('tablist', { name: '账号与认证分类' });
        await page.evaluate(() => document.getElementById('devices-btn').click());
        await page.locator('#tab-btn-auth').click();
        await page.locator('#auth-subtab-github').click();
        await page.locator('#github-auth-panel .azure-host').waitFor();
        const url = page.url();
        for (const [name, paneId] of [['Copilot', 'auth-pane-copilot'], ['Azure CLI', 'auth-pane-azure'], ['GitHub', 'auth-pane-github']]) {
          const tab = subtabs.getByRole('tab', { name, exact: true });
          assert.equal(await tab.count(), 1, `${name} subtab is exposed`);
          await tab.click();
          assert.equal(await tab.getAttribute('aria-selected'), 'true');
          assert.equal(await page.locator(`#${paneId}`).evaluate((el) => el.classList.contains('hidden')), false, `${name} pane is visible`);
          assert.equal(page.url(), url, 'in-modal subtab navigation does not modify the URL');
        }
        const github = page.locator('#github-auth-panel');
        const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
        await github.getByRole('button', { name: '+ 添加账号' }).click();
        const draftForm = dialog.locator('form');
        assert.ok(await draftForm.evaluate((form) => {
          const input = form.querySelector('input').getBoundingClientRect();
          const submit = form.querySelector('button').getBoundingClientRect();
          return Math.abs(input.bottom - submit.bottom) <= 1 && form.scrollWidth <= form.clientWidth + 1;
        }));
        await dialog.getByRole('button', { name: '取消', exact: true }).click();
        await github.getByRole('button', { name: '登录', exact: true }).click();
        await dialog.locator('.github-device-code').waitFor();
        for (const theme of ['tech', 'business', 'playful']) {
          const metrics = await page.evaluate((theme) => {
            document.documentElement.dataset.theme = theme;
            const panel = document.querySelector('#github-auth-panel');
            const rows = [...panel.querySelectorAll('.azure-host, .azure-profile, .azure-binding')];
            const dialog = document.querySelector('.github-settings-dialog');
            const controls = [panel, dialog].flatMap((p) => [...p.querySelectorAll('button:enabled, a[href]')])
              .filter((el) => el.getClientRects().length > 0);
            const bordered = (el) => parseFloat(getComputedStyle(el).borderTopWidth) >= 1;
            const form = document.querySelector('#github-auth-panel .auth-binding-form');
            const box = dialog.getBoundingClientRect();
            const luminance = (css) => css.match(/\d+/g).slice(0, 3).reduce((sum, value, index) => {
              const channel = Number(value) / 255;
              return sum + [0.2126, 0.7152, 0.0722][index]
                * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
            }, 0);
            const readable = (el) => {
              const style = getComputedStyle(el);
              const levels = [luminance(style.color), luminance(style.backgroundColor)];
              return (Math.max(...levels) + 0.05) / (Math.min(...levels) + 0.05) >= 4.5;
            };
            return {
              overflow: [document.querySelector('#admin-modal .modal-card'), panel, ...rows, form, dialog]
                .some((el) => el.scrollWidth > el.clientWidth + 1),
              centered: Math.abs(box.left + box.width / 2 - innerWidth / 2) <= 1 && box.top >= 0 && box.bottom <= innerHeight,
              cards: rows.every((el) => bordered(el) && parseFloat(getComputedStyle(el).borderRadius) > 0),
              layered: getComputedStyle(panel.querySelector('.azure-host')).backgroundColor
                !== getComputedStyle(panel.querySelector('.azure-profile')).backgroundColor,
              buttons: controls.every((el) => bordered(el) && el.offsetHeight >= 36
                && getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)'),
              lowContrast: [...controls, ...panel.querySelectorAll('.auth-status')].filter((el) => !readable(el))
                .map((el) => [el.textContent, getComputedStyle(el).color, getComputedStyle(el).backgroundColor]),
              badges: [...panel.querySelectorAll('.auth-status')].map((el) => el.textContent),
              columns: getComputedStyle(form).gridTemplateColumns.split(' ').length,
            };
          }, theme);
          assert.deepEqual(metrics, { overflow: false, centered: true, cards: true, layered: true, buttons: true, lowContrast: [],
            badges: ['未配置', '未登录', '未登录'], columns: 2 }, `${theme}/${width}`);
          if (process.env.GITHUB_SCREENSHOT_DIR) {
            await fs.mkdir(process.env.GITHUB_SCREENSHOT_DIR, { recursive: true });
            await page.screenshot({ path: path.join(process.env.GITHUB_SCREENSHOT_DIR, `github-settings-${theme}-${width}.png`) });
          }
        }
        f.setState('succeeded');
        await advancePoll(page);
        await dialog.getByText('操作成功', { exact: true }).waitFor();
        await dialog.getByRole('button', { name: '关闭' }).click();
        await github.getByText(SIGNED_IN, { exact: true }).waitFor();
        const refresh = github.getByRole('button', { name: '刷新视图' });
        const background = () => refresh.evaluate((el) => getComputedStyle(el).backgroundColor);
        await page.mouse.move(0, 0);
        const rest = await background();
        await refresh.hover();
        await refresh.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
        assert.notEqual(await background(), rest);
        await page.locator('#admin-modal-close').click();
        await page.evaluate(() => {
          window.uxFixture.state.member.role = 'family';
          document.getElementById('devices-btn').click();
        });
        assert.equal(await page.locator('#tab-btn-auth').isVisible(), false);
        assert.equal(await page.locator('#github-auth-panel:not(.hidden), #azure-auth-panel:not(.hidden)').count(), 0);
        assert.deepEqual(f.errors, []);
      } finally { await f.close(); }
    }
  });

  test('GitHub cancellation retries failed delivery after polling terminal cancelled', async () => {
    const f = await fixture(360), { page } = f;
    try {
      f.failCancel(1);
      f.deferCancel(1);
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
      const card = page.locator('#messages .github-auth-card');
      await card.getByRole('button', { name: '登录 GitHub', exact: true }).click();
      await card.locator('.github-device-code').waitFor();
      await card.getByRole('button', { name: '取消', exact: true }).click();
      await card.getByText('cancel_dispatch_failed', { exact: true }).waitFor();
      assert.equal(await card.getByText('正在取消，等待送达…', { exact: true }).isVisible(), true);
      assert.equal(await card.getByText('已取消', { exact: true }).count(), 0);
      assert.equal(await card.getByRole('button', { name: '取消', exact: true }).isEnabled(), true);
      assert.equal(await card.getByRole('button', { name: '登录 GitHub', exact: true }).count(), 0);
      assert.equal(await card.locator('.github-device-code').count(), 0);
      await Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/cancel') && response.status() === 202),
        advancePoll(page),
      ]);
      await card.getByRole('button', { name: '取消', exact: true, disabled: false }).waitFor();
      await advancePoll(page);
      await card.getByRole('button', { name: '登录 GitHub', exact: true }).waitFor();
      assert.equal(f.calls.filter((call) => call.path.endsWith('/cancel')).length, 3);
      await card.getByText('已取消', { exact: true }).waitFor();
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('a cancellation that stays pending through expiry does not hide the next device code', async () => {
    const f = await fixture(360), { page } = f;
    try {
      f.setExpiry(6500);
      f.deferCancel(20);
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
      const card = page.locator('#messages .github-auth-card');
      const login = card.getByRole('button', { name: '登录 GitHub', exact: true });
      await login.click();
      await card.locator('.github-device-code').waitFor();
      await card.getByRole('button', { name: '取消', exact: true }).click();
      await card.getByText('正在取消，等待送达…', { exact: true }).waitFor();
      await card.getByRole('button', { name: '取消', exact: true, disabled: false }).waitFor();
      await Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/cancel') && response.status() === 202),
        advancePoll(page),
      ]);
      await card.getByRole('button', { name: '取消', exact: true, disabled: false }).waitFor();
      await page.clock.fastForward(6500);
      await card.getByText('操作超时，请重试', { exact: true }).waitFor();
      f.setExpiry(60000);
      f.setState('code_ready');
      await login.click();
      await card.locator('.github-device-code').waitFor();
      assert.equal(await card.locator('.github-device-code').textContent(), 'ABCD-1234');
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('GitHub cards and Owner actions accept mixed-case dotted and 48-character profiles', async () => {
    for (const profileId of ['Work.profile-with.dots', `P${'a'.repeat(47)}`]) {
      const f = await fixture(390, profileId), { page } = f;
      try {
        await page.evaluate((event) => {
          for (const profileId of ['default', 'NATIVE']) {
            window.uxFixture.handleHubEvent({ ...event, payload: { ...event.payload, profileId } });
          }
        }, required);
        assert.equal(await page.locator('#messages .github-auth-card').count(), 0);
        await page.evaluate((event) => window.uxFixture.handleHubEvent(event),
          { ...required, payload: { ...required.payload, profileId } });
        const card = page.locator('#messages .github-auth-card');
        await card.getByRole('button', { name: '登录 GitHub', exact: true }).click();
        await card.locator('.github-device-code').waitFor();
        assert.equal(f.calls.find((call) => call.path.endsWith('/login')).body.profileId, profileId);
        await card.getByRole('button', { name: '取消', exact: true }).click();
        await page.evaluate(() => document.getElementById('devices-btn').click());
        await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
        const panel = page.locator('#github-auth-panel');
        await panel.getByLabel('仓库 owner/repo 或 owner/*').fill('example-org/*');
        await panel.getByLabel('绑定 profile').fill(profileId);
        await panel.getByRole('button', { name: '添加绑定', exact: true }).click();
        await panel.getByText(`example-org/* → ${profileId}`, { exact: true }).waitFor();
        f.setState('code_ready');
        await panel.getByRole('button', { name: '登录', exact: true }).click();
        await page.getByRole('dialog', { name: 'GitHub 远程认证' }).locator('.github-device-code').waitFor();
        assert.equal(f.calls.filter((call) => call.path.endsWith('/login')).length, 2);
        assert.equal(await panel.evaluate((element) => element.scrollWidth > element.clientWidth + 1
          || document.documentElement.scrollWidth > innerWidth), false);
        assert.deepEqual(f.errors, []);
      } finally { await f.close(); }
    }
  });

  test('GitHub card appears in an empty conversation but never exposes an untrusted device URL', async () => {
    const f = await fixture(390), { page } = f;
    try {
      f.setUri('https://github.com.evil.example/login/device');
      await page.evaluate((event) => {
        window.uxFixture.state.messages = [];
        window.uxFixture.handleHubEvent(event);
      }, required);
      const card = page.locator('#messages .github-auth-card');
      await card.getByRole('button', { name: '登录 GitHub', exact: true }).click();
      await card.getByText(/无效的 GitHub 设备码/).waitFor();
      assert.equal(await card.locator('a').count(), 0);
      assert.equal(await card.locator('.github-device-code').count(), 0);
      await card.getByRole('button', { name: '取消', exact: true }).click();
      await card.getByText('已取消', { exact: true }).waitFor();
      f.setExpiry(-1);
      await card.getByRole('button', { name: '登录 GitHub', exact: true }).click();
      await card.getByText('操作超时，请重试', { exact: true }).waitFor();
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
      f.setUri('https://github.com/login/device');
      f.setExpiry(60000);
      f.setState('code_ready');
      await page.evaluate(() => {
        const fetch = window.fetch;
        window.githubAuthFetches = [];
        window.fetch = (url, opts) => {
          if (typeof url === 'string' && url.startsWith('/api/github-auth/')) window.githubAuthFetches.push(url);
          return fetch(url, opts);
        };
      });
      await card.getByRole('button', { name: '登录 GitHub', exact: true }).click();
      await card.locator('.github-device-code').waitFor();
      f.setCode('IJKL-9012');
      await advancePoll(page);
      await card.getByText('IJKL-9012', { exact: true }).waitFor();
      const browserCallsBefore = await page.evaluate(() => {
        const before = window.githubAuthFetches.slice();
        window.uxFixture.showLogin(false);
        return before;
      });
      assert.ok(browserCallsBefore.filter((url) => url.startsWith('/api/github-auth/operations/')).length >= 2);
      const callsBefore = f.calls.length;
      await advancePoll(page);
      assert.deepEqual(await page.evaluate(() => window.githubAuthFetches), browserCallsBefore);
      assert.equal(f.calls.length, callsBefore, 'sign-out stops operation queries');
      assert.equal(await page.locator('#app-view:not(.hidden)').count(), 0);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('GitHub cards remain distinct per host/profile in the current group conversation', async () => {
    const f = await fixture(360), { page } = f;
    try {
      await page.evaluate((event) => {
        window.uxFixture.state.sessions.find((session) => session.sessionId === 'chat').kind = 'room';
        const defaultProfile = event.payload.profileId;
        for (const [hostId, profileId] of [['host-0', defaultProfile], ['host-1', defaultProfile], ['host-0', 'bob_work']]) {
          window.uxFixture.handleHubEvent({ ...event, hostId, payload: { ...event.payload, profileId } });
        }
      }, required);
      const cards = page.locator('#messages .github-auth-card');
      assert.equal(await cards.count(), 3);
      await cards.nth(1).getByRole('button', { name: '忽略', exact: true }).click();
      assert.equal(await cards.count(), 2);
      await page.evaluate(() => window.uxFixture.renderMessages());
      assert.equal(await cards.count(), 2);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('GitHub required cards restore from HTTP session snapshots without stale poll regression', async () => {
    const f = await fixture(390), { page } = f;
    try {
      const snapshot = { ...required, ts: '2026-12-01T00:00:00.000Z' };
      await page.route(/\/api\/sessions\/chat\/messages(\?|$)/, (route) => route.fulfill({ contentType: 'application/json',
        body: JSON.stringify({ session: { sessionId: 'chat', hostId: 'host-0', githubAuthStatuses: [snapshot] }, messages: [] }) }));
      await page.evaluate(() => window.uxFixture.loadMessages('chat', { isPoll: true }));
      const card = page.locator('#messages .github-auth-card');
      await card.getByRole('button', { name: '登录 GitHub', exact: true }).click();
      await card.locator('.github-device-code').waitFor();
      f.setState('succeeded');
      await advancePoll(page);
      await card.getByText(SIGNED_IN, { exact: true }).waitFor();
      await page.evaluate(() => window.uxFixture.loadMessages('chat', { isPoll: true }));
      await card.getByText(SIGNED_IN, { exact: true }).waitFor();
      await page.evaluate((event) => window.uxFixture.handleHubEvent({
        ...event, ts: new Date(Date.now() + 1000).toISOString(),
        payload: { ...event.payload, status: 'authenticated', repo: 'example-org/other', login: 'other-login' },
      }), required);
      assert.equal(await card.count(), 1);
      assert.equal(await card.getByText(SIGNED_IN, { exact: true }).isVisible(), true);
      assert.match(await card.locator('.mcp-auth-card-subtitle').textContent(), /example-org\/web-agent-hub$/);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  for (const status of ['authenticated', 'auth_required']) {
    test(`restored GitHub probe errors reconcile to ${status} without a host action`, async () => {
      const f = await fixture(390), { page } = f;
      const releaseConfig = deferred();
      try {
        const ts = '2026-12-10T10:00:00.000Z';
        const snapshot = { ...required, ts, payload: { ...required.payload, status: 'error',
          ...(status === 'auth_required' ? { probeTimedOut: true } : {}) } };
        const checkedAt = new Date(Date.parse(ts) + (status === 'authenticated' ? -5000 : 1000)).toISOString();
        await page.route(/\/api\/sessions\/chat\/messages(\?|$)/, (route) => route.fulfill({
          json: { session: { sessionId: 'chat', hostId: 'host-0', githubAuthStatuses: [snapshot] }, messages: [] },
        }));
        await page.route('**/api/github-auth/config', async (route) => {
          await releaseConfig.promise;
          await route.fulfill({ json: { hosts: [{ hostId: 'host-0', online: true, githubAuth: {
            deviceLoginConfigured: true, profiles: [{ profileId: PROFILE_ID, status, checkedAt, login: LOGIN }],
          } }] } });
        });
        const reloadChat = () => page.evaluate(() => window.uxFixture.loadMessages('chat', { isPoll: true }));
        await reloadChat();
        const card = page.locator('#messages .github-auth-card');
        await card.getByText(status === 'authenticated' ? 'GitHub 状态检查失败' : 'GitHub 状态探测超时', { exact: true }).waitFor();
        releaseConfig.resolve();
        const login = card.getByRole('button', { name: '登录 GitHub', exact: true });
        if (status === 'authenticated') await card.waitFor({ state: 'detached' });
        else await login.and(page.locator('button:enabled')).waitFor();
        await reloadChat();
        if (status === 'authenticated') assert.equal(await card.count(), 0, 'same-timestamp replay cannot reopen the card');
        else assert.equal(await card.getByText(/本地凭据未丢失|无需重新登录/).count(), 0);
        assert.equal(f.calls.some(({ path, method }) => method === 'POST' && path.includes('/github-auth/')), false);
      } finally {
        releaseConfig.resolve();
        await f.close();
      }
    });
  }

  test('chat refresh probes the matching online profile and waits for fresh inventory before showing login', async () => {
    const f = await fixture(360), { page } = f;
    const releaseResult = deferred();
    try {
      const ts = '2026-12-10T10:00:00.000Z';
      let recovered = false, polls = 0;
      await page.route('**/api/github-auth/config', (route) => route.fulfill({ json: {
        hosts: [{ hostId: 'host-0', online: true, githubAuth: {
          deviceLoginConfigured: true, checkedAt: '2026-12-10T10:01:00Z', profiles: [
            { profileId: PROFILE_ID, status: 'auth_required', checkedAt: recovered ? '2026-12-10T10:00:01Z' : ts },
            { profileId: 'other', status: 'authenticated', checkedAt: '2026-12-10T10:01:00Z', login: 'other' },
          ],
        } }],
      } }));
      await page.route('**/api/github-auth/operations/*', async (route) => {
        if (++polls > 1) {
          await releaseResult.promise;
          recovered = true;
        }
        await route.fulfill({ json: {
          operationId: new URL(route.request().url()).pathname.split('/').at(-1),
          hostId: 'host-0', profileId: PROFILE_ID, status: recovered ? 'succeeded' : 'pending',
        } });
      });
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), {
        ...required, ts, payload: { ...required.payload, status: 'error' },
      });
      const card = page.locator('#messages .github-auth-card');
      const refresh = card.getByRole('button', { name: '刷新宿主状态', exact: true });
      const firstPoll = page.waitForResponse((response) => response.url().includes('/github-auth/operations/'));
      await refresh.click();
      await firstPoll;
      assert.equal(await refresh.isDisabled(), true);
      assert.equal(await card.getByText('GitHub 状态检查失败', { exact: true }).count(), 1);
      const login = card.getByRole('button', { name: '登录 GitHub', exact: true });
      assert.equal(await login.count(), 0, 'old evidence and a different profile cannot replace the error');
      releaseResult.resolve();
      await advancePoll(page);
      await login.and(page.locator('button:enabled')).waitFor();
      assert.equal(await card.getByText(/无需重新登录/).count(), 0);
      assert.deepEqual(f.calls.filter(({ path }) => path.endsWith('/action')), [{
        path: '/api/github-auth/hosts/host-0/action', method: 'POST', body: { action: 'refresh', profileId: PROFILE_ID },
      }]);
    } finally {
      releaseResult.resolve();
      await f.close();
    }
  });

  for (const online of [true, false]) {
    test(`chat refresh falls back to inventory when the host profile is ${online ? 'busy' : 'offline'}`, async () => {
      const f = await fixture(390), { page } = f;
      try {
        let configReads = 0;
        f.setBusy({ error: 'profile_busy' });
        await page.route('**/api/github-auth/config', (route) => route.fulfill({ json: {
          hosts: [{ hostId: 'host-0', online, githubAuth: {
            profiles: ++configReads === 1 ? [] : [{
              profileId: PROFILE_ID, status: 'authenticated', login: LOGIN, checkedAt: '2026-12-10T10:00:01Z',
            }],
          } }],
        } }));
        await page.evaluate((event) => window.uxFixture.handleHubEvent(event), {
          ...required, ts: '2026-12-10T10:00:00Z', payload: { ...required.payload, status: 'error' },
        });
        const card = page.locator('#messages .github-auth-card');
        await card.getByRole('button', { name: '刷新宿主状态', exact: true }).click();
        await card.waitFor({ state: 'detached' });
        assert.equal(f.calls.filter(({ path }) => path.endsWith('/action')).length, online ? 1 : 0);
        assert.equal(f.calls.some(({ path }) => path.startsWith('/api/github-auth/operations/')), false);
      } finally { await f.close(); }
    });
  }

  test('Receive-only WebSocket clients keep MCP, approval and question controls through authenticated HTTP', async () => {
    const f = await fixture(390), { page } = f;
    try {
      await page.evaluate(async () => {
        const { state } = window.uxFixture;
        state.ws = { readyState: WebSocket.OPEN, send: () => { throw new Error('Browser token is receive-only'); } };
        await window.uxFixture.refreshMcpSettings();
        await window.uxFixture.sendMcpReconnect('github');
        state.pendingApproval = { approvalId: 'approval', turnId: 'turn', hostId: 'host-0' };
        await window.uxFixture.sendApprovalDecision('allowed-once');
        state.pendingQuestion = {
          questionId: 'question', turnId: 'turn', hostId: 'host-0',
          questions: [{ id: 'ask_user', question: 'Continue?', options: [{ label: 'Yes' }] }],
          drafts: { ask_user: { selected: ['Yes'], custom: '' } },
        };
        await window.uxFixture.sendQuestionAnswer();
      });
      assert.deepEqual(f.calls.filter((call) => call.path === '/api/pubsub/command').map((call) => call.body.type),
        ['mcp.list', 'mcp.reconnect', 'turn.approval_decision', 'turn.question_answer']);
      await page.route('**/api/pubsub/command', (route) => route.fulfill({ status: 503,
        contentType: 'application/json', body: JSON.stringify({ error: 'dispatch_failed' }) }));
      page.on('dialog', (dialog) => dialog.accept());
      await page.evaluate(async () => {
        window.uxFixture.state.pendingApproval = { approvalId: 'retry', turnId: 'turn', hostId: 'host-0' };
        await window.uxFixture.sendApprovalDecision('rejected');
      });
      assert.equal(await page.evaluate(() => window.uxFixture.state.pendingApproval.approvalId), 'retry');
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('409 profile_busy renders Chinese countdown, supports cancel/resume and legacy fallback across settings and chat', async () => {
    const f = await fixture(360), { page } = f;
    try {
      const busyOpId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      // 1) Settings dialog + host card: 409 with expiresAt + activeOperation
      f.setBusy((now) => {
        const expiresAt = new Date(now + 65000).toISOString();
        return {
          error: 'profile_busy',
          expiresAt,
          retryAfterSec: 65,
          activeOperation: { operationId: busyOpId, action: 'login', status: 'code_ready', expiresAt },
        };
      });
      await page.evaluate(() => document.getElementById('devices-btn').click());
      await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
      const panel = page.locator('#github-auth-panel');
      const hostCard = panel.locator('.azure-host').first();
      await hostCard.getByRole('button', { name: '登录', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
      await dialog.getByText(/该账号当前有进行中的认证操作，约 01:05 后自动释放可重试/).waitFor();
      assert.doesNotMatch(await dialog.textContent(), /profile_busy/);
      assert.equal(await dialog.getByRole('button', { name: '取消原操作', exact: true }).isVisible(), true);
      assert.equal(await dialog.getByRole('button', { name: '恢复查看原操作', exact: true }).isVisible(), true);

      // Countdown decrements in real time on both dialog and host card notice
      await page.clock.fastForward(5000);
      await dialog.getByText(/约 01:00 后自动释放可重试/).waitFor();
      const hostNotice = hostCard.locator('.github-host-notice');
      assert.match(await hostNotice.textContent(), /约 01:00 后自动释放可重试/);
      assert.doesNotMatch(await hostNotice.textContent(), /profile_busy/);

      // Reaching 0 switches to expired hint and hides busy actions
      await page.clock.fastForward(61000);
      await dialog.getByText(/原认证锁已到期，现在可以重试/).waitFor();
      assert.match(await hostNotice.textContent(), /原认证锁已到期，现在可以重试/);
      assert.equal(await dialog.getByRole('button', { name: '取消原操作', exact: true }).isVisible(), false);
      assert.equal(await dialog.getByRole('button', { name: '重试', exact: true }).isVisible(), true);

      // Trigger busy again, then cancel original operation and retry immediately
      await dialog.getByRole('button', { name: '重试', exact: true }).click();
      await dialog.getByText(/约 01:05 后自动释放可重试/).waitFor();
      await dialog.getByRole('button', { name: '取消原操作', exact: true }).click();
      await dialog.getByText(/已取消原操作，现在可以重试/).waitFor();
      assert.ok(f.calls.some((call) => call.path.endsWith(`/operations/${busyOpId}/cancel`)));
      f.setState('code_ready');
      await dialog.getByRole('button', { name: '重试', exact: true }).click();
      await dialog.locator('.github-device-code').waitFor();
      assert.equal(await dialog.locator('.github-device-code').textContent(), 'ABCD-1234');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();

      // 2) Resume original operation from host card busy actions
      f.setBusy((now) => {
        const expiresAt = new Date(now + 45000).toISOString();
        return {
          error: 'profile_busy',
          expiresAt,
          retryAfterSec: 45,
          activeOperation: { operationId: busyOpId, action: 'login', status: 'code_ready', expiresAt },
        };
      });
      await hostCard.getByRole('button', { name: '登录', exact: true }).click();
      await dialog.getByText(/约 00:45 后自动释放可重试/).waitFor();
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      f.setState('code_ready');
      await hostCard.getByRole('button', { name: '恢复查看原操作', exact: true }).click();
      await dialog.locator('.github-device-code').waitFor();
      assert.equal(await dialog.locator('.github-device-code').textContent(), 'ABCD-1234');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();

      // 3) Legacy fallback: 409 without expiresAt or activeOperation
      f.setBusy({ error: 'profile_busy' });
      await hostCard.getByRole('button', { name: '登录', exact: true }).click();
      await dialog.getByText(/最长 10 分钟后自动释放/).waitFor();
      assert.doesNotMatch(await dialog.textContent(), /profile_busy/);
      assert.equal(await dialog.getByRole('button', { name: '取消原操作', exact: true }).isVisible(), false);
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      await page.locator('#admin-modal-close').click();

      // 4) Chat card at 360px mobile viewport: countdown + cancel + no horizontal overflow
      f.setBusy((now) => {
        const expiresAt = new Date(now + 30000).toISOString();
        return {
          error: 'profile_busy',
          expiresAt,
          retryAfterSec: 30,
          activeOperation: { operationId: busyOpId, action: 'login', status: 'code_ready', expiresAt },
        };
      });
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
      const chatCard = page.locator('#messages .github-auth-card');
      await chatCard.getByRole('button', { name: '登录 GitHub', exact: true }).click();
      await chatCard.getByText(/约 00:30 后自动释放可重试/).waitFor();
      assert.doesNotMatch(await chatCard.textContent(), /profile_busy/);
      const chatOverflow = await chatCard.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        return [...el.querySelectorAll('button, a[href]')].some((btn) => {
          const r = btn.getBoundingClientRect();
          return r.left < bounds.left || r.right > bounds.right || r.height < 30;
        });
      });
      assert.equal(chatOverflow, false, '360px chat card profile_busy buttons must not overflow');
      await page.clock.fastForward(4000);
      await chatCard.getByText(/约 00:26 后自动释放可重试/).waitFor();
      await chatCard.getByRole('button', { name: '取消原操作', exact: true }).click();
      await chatCard.getByText(/已取消原操作，现在可以重试/).waitFor();
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  for (const status of [202, 503]) {
    test(`profile_busy cancellation polls and recovers after HTTP ${status}`, async () => {
      const f = await fixture(360), { page } = f;
      try {
        const operationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
        const operationPath = `/operations/${operationId}`;
        f.setBusy((now) => {
          const expiresAt = new Date(now + 10000).toISOString();
          return { error: 'profile_busy', expiresAt,
            activeOperation: { operationId, action: 'login', status: 'code_ready', expiresAt } };
        });
        if (status === 202) f.deferCancel(1);
        else f.failCancel(20);
        await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
        const card = page.locator('#messages .github-auth-card');
        const login = card.getByRole('button', { name: '登录 GitHub', exact: true });
        await login.click();
        const [initial] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith(`${operationPath}/cancel`) && r.status() === status),
          page.waitForResponse((r) => r.url().endsWith(operationPath) && r.request().method() === 'GET', { timeout: 5000 }),
          card.getByRole('button', { name: '取消原操作', exact: true }).click(),
        ]);
        if (status === 202) {
          assert.deepEqual(await initial.json(), { cancelDelivered: false });
          await card.getByText('已取消原操作，现在可以重试。', { exact: true }).waitFor();
          assert.equal(f.calls.filter(({ path }) => path.endsWith(`${operationPath}/cancel`)).length, 2);
        } else {
          await card.getByText('正在取消，等待送达…', { exact: true }).waitFor();
          await page.clock.fastForward(11000);
          await card.getByText('操作超时，请重试', { exact: true }).waitFor();
          f.setBusy(null);
        }
        f.setState('code_ready');
        await login.click();
        await card.locator('.github-device-code').waitFor();
      } finally { await f.close(); }
    });
  }

  test('switching sessions stops the old busy cancellation and restores its login guidance', async () => {
    const f = await fixture(360), { page } = f;
    try {
      const operationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const operationPath = `/operations/${operationId}`;
      const requests = [];
      await page.route(`**${operationPath}`, (route) => {
        requests.push('poll');
        return route.fulfill({ json: { operationId, hostId: 'host-0', profileId: PROFILE_ID, status: 'pending' } });
      });
      f.setBusy((now) => {
        const expiresAt = new Date(now + 60000).toISOString();
        return { error: 'profile_busy', expiresAt,
          activeOperation: { operationId, action: 'login', status: 'code_ready', expiresAt } };
      });
      f.deferCancel(20);
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), required);
      const card = page.locator('#messages .github-auth-card');
      const login = card.getByRole('button', { name: '登录 GitHub', exact: true });
      await login.click();
      await Promise.all([
        page.waitForResponse((response) => response.url().endsWith(operationPath)),
        card.getByRole('button', { name: '取消原操作', exact: true }).click(),
      ]);
      await card.getByText('正在取消，等待送达…', { exact: true }).waitFor();
      await page.evaluate(() => window.uxFixture.selectSession('watch', { expandTree: false }));
      assert.equal(await card.count(), 0);
      await page.clock.runFor(4500);
      const pollsWhileAway = requests.length;
      await page.evaluate(() => window.uxFixture.selectSession('chat', { expandTree: false }));
      assert.equal(await card.getByText('正在取消，等待送达…', { exact: true }).count(), 0);
      assert.equal(await login.isEnabled(), true);
      assert.equal(pollsWhileAway, 1, 'switching away must prevent further polls');
      assert.equal(f.calls.filter(({ path }) => path.endsWith(`${operationPath}/cancel`)).length, 1);
      f.setBusy(null);
      f.setState('code_ready');
      await login.click();
      await card.locator('.github-device-code').waitFor();
    } finally { await f.close(); }
  });

  test('cliUpgradeRequired and cli_upgrade_required render clear Chinese upgrade guidance in host cards and dialog', async () => {
    const f = await fixture(360), { page } = f;
    try {
        await page.route('**/api/github-auth/config', (route) => route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            bindings: {},
            oauthClientId: 'Iv1.exampleApp',
            hubDeviceLoginConfigured: true,
            oauthClientIdSource: 'hub_config',
            hosts: [{
              hostId: 'host-0',
              displayName: 'Dev PC',
              online: true,
              githubAuth: {
                cliAvailable: true,
                cliUpgradeRequired: true,
                cliVersion: '2.71.2',
                deviceLoginConfigured: true,
                supportsRemoteClientId: true,
                profiles: [{ profileId: PROFILE_ID, status: 'error', host: 'github.com' }],
              },
            }],
          }),
        }));
        await page.route('**/api/github-auth/operations/*', (route) => {
          const opId = new URL(route.request().url()).pathname.split('/').at(-1);
          return route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({
              operationId: opId,
              hostId: 'host-0',
              profileId: PROFILE_ID,
              status: 'failed',
              error: 'cli_upgrade_required',
              expiresAt: new Date(Date.now() + 60000).toISOString(),
            }),
          });
        });
        await page.evaluate(() => document.getElementById('devices-btn').click());
        await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
        const panel = page.locator('#github-auth-panel');
        const hostCard = panel.locator('.azure-host').first();
        await hostCard.getByText('在线 · 1 个 Agent · GitHub CLI 版本过旧 (2.71.2)，需升级', { exact: true }).waitFor();
        await hostCard.getByText('需升级 gh', { exact: true }).waitFor();
        await hostCard.getByText(/winget upgrade --id GitHub\.cli -e/).waitFor();
        await hostCard.getByRole('button', { name: '刷新', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
        await dialog.getByText(/宿主机 GitHub CLI \(gh\) 版本过旧，不支持 --no-refresh \/ --json/).waitFor();
        assert.doesNotMatch(await dialog.textContent(), /cli_upgrade_required/);
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        assert.match(await hostCard.locator('.github-host-notice').textContent(), /版本过旧/);
        assert.equal(await panel.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
        assert.deepEqual(f.errors, []);
      } finally { await f.close(); }
    });

  test('probeTimedOut renders clear load-timeout guidance and stale failure notice clears once heartbeat recovers', async () => {
    const f = await fixture(360), { page } = f;
    try {
      let recovered = false;
      await page.route('**/api/github-auth/config', (route) => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          bindings: {},
          oauthClientId: 'Iv1.exampleApp',
          hubDeviceLoginConfigured: true,
          oauthClientIdSource: 'hub_config',
          hosts: [{
            hostId: 'host-0',
            displayName: 'Dev PC',
            online: true,
            githubAuth: recovered
              ? {
                  cliAvailable: true,
                  deviceLoginConfigured: true,
                  supportsRemoteClientId: true,
                  checkedAt: new Date(Date.now() + 60000).toISOString(),
                  profiles: [{ profileId: PROFILE_ID, status: 'authenticated', login: LOGIN, host: 'github.com', checkedAt: new Date(Date.now() + 60000).toISOString() }],
                }
              : {
                  cliAvailable: true,
                  probeTimedOut: true,
                  deviceLoginConfigured: true,
                  supportsRemoteClientId: true,
                  checkedAt: new Date().toISOString(),
                  profiles: [{ profileId: PROFILE_ID, status: 'error', host: 'github.com', checkedAt: new Date().toISOString() }],
                },
          }],
        }),
      }));
      await page.route('**/api/github-auth/operations/*', (route) => {
        const opId = new URL(route.request().url()).pathname.split('/').at(-1);
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            operationId: opId,
            hostId: 'host-0',
            profileId: PROFILE_ID,
            status: 'failed',
            error: 'login_failed',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          }),
        });
      });
      await page.evaluate(() => document.getElementById('devices-btn').click());
      await page.locator('#tab-btn-auth').click(); await page.locator('#auth-subtab-github').click();
      const panel = page.locator('#github-auth-panel');
      const hostCard = panel.locator('.azure-host').first();
      await hostCard.getByText('在线 · 1 个 Agent · GitHub CLI 可用 · 最近一次探测超时', { exact: true }).waitFor();
      await hostCard.getByText(/宿主机 GitHub 状态探测超时（可能当前负载较高），本地凭据未丢失/).waitFor();
      await hostCard.getByRole('list', { name: 'Agent' }).getByText('探测超时', { exact: true }).waitFor();
      assert.equal(await hostCard.getByText('GitHub CLI 不可用').count(), 0);

      // Trigger a failed login so the failure notice appears
      await hostCard.getByRole('button', { name: '登录', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'GitHub 远程认证' });
      await dialog.getByText(/操作失败 · login_failed/).waitFor();
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      assert.match(await hostCard.locator('.github-host-notice').textContent(), /操作失败 · login_failed/);

      // Once heartbeat recovers to authenticated, refreshing the view clears the stale failure notice
      recovered = true;
      await panel.getByRole('button', { name: '刷新视图', exact: true }).click();
      await hostCard.getByText(SIGNED_IN, { exact: true }).waitFor();
      assert.equal(await hostCard.locator('.github-host-notice').textContent(), '');
      assert.equal(await panel.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('newer auth_required replaces live login polling and ignores the delayed success response', { timeout: 20000 }, async (t) => {
    const require = createRequire(import.meta.url);
    const load = Module._load;
    const registration = t.mock.method(Module, '_load', function (name, ...args) {
      return name === '@azure/functions' ? { app: { http() {} } } : load.call(this, name, ...args);
    });
    const { handleGithubStatus, handleGithubLogin, handleGetGithubOperation, handleUpdateGithubOperation } = require('../../api/src/functions/githubAuth.js');
    const { signSessionToken } = require('../../api/src/lib/auth.js');
    const { MemoryStore, resetStoreForTest } = require('../../api/src/lib/store.js');
    registration.mock.restore();
    for (const [name, value] of Object.entries({
      HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }]),
      HUB_HOST_TOKENS_JSON: JSON.stringify({ 'host-0': 'test-host-token' }),
      HUB_SESSION_SECRET: 'github-auth-browser-fixture-secret',
      WEB_PUBSUB_CONNECTION_STRING: 'Endpoint=https://unit.test;AccessKey=dummy-test-key',
    })) {
      const previous = process.env[name];
      process.env[name] = value;
      t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    }
    const store = new MemoryStore();
    resetStoreForTest(store);
    await store.upsertHost({ hostId: 'host-0', githubAuth: { deviceLoginConfigured: true } });
    store.sessions.set('chat', { sessionId: 'chat', hostId: 'host-0', memberId: 'owner' });
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (String(url).includes('session%3Achat')) sent.push(JSON.parse(options.body));
      return { ok: true, status: 202 };
    });
    const hostRequest = (body, params = {}) => ({
      params: { hostId: 'host-0', ...params },
      headers: new Map([['x-hub-host-id', 'host-0'], ['authorization', 'Bearer test-host-token']]),
      json: async () => body,
    });
    const target = { sessionId: 'chat', profileId: PROFILE_ID, repo: PROJECT_REPO };
    const report = () => handleGithubStatus(hostRequest({ ...target, status: 'auth_required' }));
    const ownerHeaders = new Map([['cookie', `hub_session=${signSessionToken('owner', process.env)}`]]);
    const pendingPoll = deferred(), releasePoll = deferred();
    const f = await fixture(390), { page } = f;
    let operationId;
    try {
      await page.route('**/api/github-auth/hosts/host-0/login', async (route) => {
        const started = await handleGithubLogin({
          params: { hostId: 'host-0' }, headers: ownerHeaders, json: async () => route.request().postDataJSON(),
        });
        assert.equal(started.status, 202);
        ({ operationId } = started.jsonBody);
        const device = await handleUpdateGithubOperation(hostRequest({
          status: 'code_ready', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device',
        }, { opId: operationId }));
        assert.equal(device.status, 200);
        await route.fulfill({ status: started.status, json: started.jsonBody });
      });
      let polls = 0;
      await page.route('**/api/github-auth/operations/*', async (route) => {
        assert.ok(route.request().url().endsWith(`/operations/${operationId}`));
        const result = await handleGetGithubOperation({ params: { opId: operationId }, headers: ownerHeaders });
        if (++polls === 2) {
          pendingPoll.resolve();
          await releasePoll.promise;
        }
        await route.fulfill({ status: result.status, json: result.jsonBody });
      });
      const card = page.locator('#messages .github-auth-card');
      const login = card.getByRole('button', { name: '登录 GitHub', exact: true });
      assert.equal((await report()).status, 200);
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), sent[0]);
      await login.click();
      await card.locator('.github-device-code').waitFor();
      const succeeded = await handleUpdateGithubOperation(hostRequest({
        status: 'succeeded', profile: { profileId: PROFILE_ID, status: 'authenticated', login: LOGIN, host: 'github.com' },
      }, { opId: operationId }));
      assert.equal(succeeded.status, 200);
      assert.equal(sent.length, 2);
      await advancePoll(page);
      await pendingPoll.promise;
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), sent[1]);
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), sent[0]);
      assert.equal(await card.getAttribute('data-status'), 'connecting', 'stale guidance must not interrupt login');
      assert.deepEqual((await report()).jsonBody, { ok: true, deduped: false });
      assert.deepEqual((await store.getSession('chat')).githubAuthStatuses, [sent[2]]);
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), sent[2]);
      assert.equal(await card.getAttribute('data-status'), 'auth_required', 'guidance updates before the poll returns');
      assert.equal(await card.locator('.github-device-code').count(), 0);
      const response = page.waitForResponse((result) => result.url().endsWith(`/operations/${operationId}`));
      releasePoll.resolve();
      assert.equal((await (await response).json()).status, 'succeeded');
      await page.clock.runFor(4500);
      assert.equal(await card.getAttribute('data-status'), 'auth_required');
      assert.equal(await login.isEnabled(), true);
      assert.equal(await card.getByText(SIGNED_IN, { exact: true }).count(), 0);
      assert.equal(polls, 2);
    } finally {
      releasePoll.resolve();
      await f.close();
    }
  });

  test('inconclusive GitHub probes never ask for login and ignored cards stay dismissed until recovery and sign-out', async () => {
    for (const width of [360, 1280]) {
      const f = await fixture(width), { page } = f;
      try {
        const card = page.locator('#messages .github-auth-card');
        const login = card.getByRole('button', { name: '登录 GitHub', exact: true });
        const ignore = card.getByRole('button', { name: '忽略', exact: true });
        let evidenceAt = Date.parse('2026-12-10T10:00:00Z');
        const report = async (status, probeTimedOut) => {
          evidenceAt += 121000;
          await page.evaluate((event) => window.uxFixture.handleHubEvent(event), {
            ...required, ts: new Date(evidenceAt).toISOString(),
            payload: { ...required.payload, status, probeTimedOut, login: LOGIN },
          });
        };
        await report('error');
        await card.getByText('GitHub 状态检查失败', { exact: true }).waitFor();
        assert.equal(await card.getByText('需要登录 GitHub', { exact: true }).count(), 0);
        assert.equal(await login.count(), 0);
        await report('auth_required', true);
        await card.getByText('GitHub 状态探测超时', { exact: true }).waitFor();
        assert.equal(await login.count(), 0);
        assert.equal(await card.getByText(/本地凭据未丢失/).count(), 1);
        const refresh = card.getByRole('button', { name: '刷新宿主状态', exact: true });
        const config = page.waitForResponse((response) => response.url().endsWith('/api/github-auth/config'));
        await refresh.click();
        await config;
        await refresh.and(page.locator('button:enabled')).waitFor();
        assert.equal(await card.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return document.documentElement.scrollWidth <= innerWidth && [...element.querySelectorAll('button')].every((button) => {
            const rect = button.getBoundingClientRect();
            return rect.left >= bounds.left && rect.right <= bounds.right && rect.height >= 32;
          });
        }), true, `${width}px`);
        await ignore.click();
        for (const [status, timedOut] of [['auth_required', true], ['error'], ['auth_required']]) {
          await report(status, timedOut);
          assert.equal(await card.count(), 0);
        }
        await report('authenticated');
        await report('error');
        assert.equal(await card.count(), 0, 'an error after recovery is not a new login requirement');
        await report('auth_required');
        await login.waitFor();
        await ignore.click();
        await report('auth_required');
        assert.equal(await card.count(), 0, 'a repeated login requirement does not reopen a dismissed card');
        await report('authenticated');
        await report('auth_required');
        await login.waitFor();
      } finally { await f.close(); }
    }
  });

  test('authenticated status and session restore never pop up noisy signed-in cards while newer auth_required re-opens', async () => {
    const f = await fixture(390), { page } = f;
    try {
      const card = page.locator('#messages .github-auth-card');
      // 1) Direct authenticated event with no prior auth_required card must not render any card.
      const authEvent = {
        type: 'github.auth_status',
        hostId: 'host-0',
        sessionId: 'chat',
        ts: '2026-12-10T10:00:00.000Z',
        payload: { profileId: PROFILE_ID, status: 'authenticated', login: LOGIN, repo: PROJECT_REPO, displayName: 'Dev PC' },
      };
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), authEvent);
      assert.equal(await card.count(), 0);

      // 2) Out-of-order older auth_required must not pop up a card.
      const staleRequired = {
        ...required,
        ts: '2026-12-10T09:59:00.000Z',
      };
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), staleRequired);
      assert.equal(await card.count(), 0);

      // 3) restoreSession via HTTP loadMessages with authenticated snapshot must not render any card.
      await page.route(/\/api\/sessions\/chat\/messages(\?|$)/, (route) => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          session: { sessionId: 'chat', hostId: 'host-0', githubAuthStatuses: [authEvent] },
          messages: [],
        }),
      }));
      await page.evaluate(() => window.uxFixture.loadMessages('chat', { isPoll: true }));
      assert.equal(await card.count(), 0);

      // 4) Newer auth_required timestamp re-opens the login guidance card.
      const newerRequired = {
        ...required,
        ts: '2026-12-10T10:05:00.000Z',
      };
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), newerRequired);
      await card.waitFor();
      assert.equal(await card.count(), 1);
      assert.equal(await card.getByRole('button', { name: '登录 GitHub', exact: true }).isVisible(), true);

      // 5) Subsequent background authenticated event auto-dismisses the card without leaving "已登录 + 忽略" noise.
      const resolvedAuth = {
        ...authEvent,
        ts: '2026-12-10T10:06:00.000Z',
      };
      await page.evaluate((event) => window.uxFixture.handleHubEvent(event), resolvedAuth);
      assert.equal(await card.count(), 0);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('Copilot sign-in turn failure renders inline chat login box with device flow, resume CTA and adapter fallbacks at 360px and 1280px', async () => {
    for (const width of [360, 1280]) {
      const f = await fixture(width), { page } = f;
      try {
        let opStatus = 'code_ready';
        let hostAdapter = 'copilot-cli';
        const opId = '11111111-2222-3333-4444-555555555555';
        await page.route('**/api/hosts', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            hosts: [{
              hostId: 'host-0',
              displayName: 'Dev PC',
              adapterType: hostAdapter,
              online: true,
              controlPlane: hostAdapter === 'copilot-cli' ? { copilotAuthDeviceLogin: true } : {},
              workspaceTree: [],
            }],
          }),
        }));
        await page.route('**/api/copilot-auth/hosts/host-0/login', (route) => route.fulfill({
          status: 202,
          contentType: 'application/json',
          body: JSON.stringify({ operationId: opId, expiresAt: new Date(Date.now() + 60000).toISOString() }),
        }));
        await page.route(`**/api/copilot-auth/operations/${opId}`, (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            operationId: opId,
            hostId: 'host-0',
            status: opStatus,
            ...(opStatus === 'code_ready' ? {
              verificationUri: 'https://github.com/login/device',
              userCode: 'WXYZ-4321',
            } : {}),
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          }),
        }));
        await page.evaluate(() => {
          const { state } = window.uxFixture;
          const h0 = state.hosts.find((h) => h.hostId === 'host-0');
          if (h0) {
            h0.adapterType = 'copilot-cli';
            h0.online = true;
            h0.controlPlane = { ...(h0.controlPlane || {}), copilotAuthDeviceLogin: true };
          }
          state.queuePausedMap ||= new Map();
          state.queuePausedMap.set('chat', { interruptedTurnId: 't_signin_1', canResume: true });
          window.uxFixture.handleHubEvent({
            type: 'turn.error',
            hostId: 'host-0',
            sessionId: 'chat',
            turnId: 't_signin_1',
            payload: { message: 'This session is not signed in.', authRequired: { kind: 'copilot' } },
          });
        });

        const card = page.locator('#messages .copilot-auth-card');
        await card.waitFor();
        const loginBtn = card.getByRole('button', { name: '登录 Copilot', exact: true });
        await loginBtn.waitFor();

        // Check zero horizontal overflow and >= 36px touch target height at 360px/1280px.
        const layoutOk = await card.evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          const controlsOk = [...el.querySelectorAll('button, a[href]')].every((btn) => {
            const r = btn.getBoundingClientRect();
            return r.left >= bounds.left - 1 && r.right <= bounds.right + 1 && r.height >= 34;
          });
          return controlsOk && el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth;
        });
        assert.equal(layoutOk, true, `copilot auth card must not overflow at ${width}px`);

        await loginBtn.click();
        await advancePoll(page);
        await card.getByText('WXYZ-4321', { exact: true }).waitFor();
        const link = card.getByRole('link', { name: '前往 GitHub 授权 ↗' });
        assert.equal(await link.getAttribute('href'), 'https://github.com/login/device');

        opStatus = 'succeeded';
        await advancePoll(page);
        await card.getByText('已登录 Copilot CLI', { exact: true }).waitFor();
        await card.getByRole('button', { name: '继续刚才那条', exact: true }).waitFor();

        // DSH host fallback shows desktop guidance without a broken login button.
        hostAdapter = 'dsh';
        await page.evaluate(() => {
          const { state } = window.uxFixture;
          const h0 = state.hosts.find((h) => h.hostId === 'host-0');
          if (h0) {
            h0.adapterType = 'dsh';
            h0.controlPlane = {};
          }
          window.uxFixture.handleHubEvent({
            type: 'turn.error',
            hostId: 'host-0',
            sessionId: 'chat',
            turnId: 't_signin_dsh',
            payload: { message: 'This session is not signed in.', authRequired: { kind: 'copilot' } },
          });
        });
        await card.getByText('需要在 DSH Desktop 中重新登录', { exact: true }).waitFor();
        assert.equal(await card.getByRole('button', { name: '登录 Copilot', exact: true }).count(), 0);
        assert.deepEqual(f.errors, []);
      } finally { await f.close(); }
    }
  });

  test('Copilot chat card rejects phishing URIs, retries undelivered cancel, ignores explicit github auth errors, and respects handover/rooms', async () => {
    const f = await fixture(360), { page } = f;
    try {
      const opId = '22222222-3333-4444-5555-666666666666';
      let pollUri = 'https://evil.attacker.com/login/device';
      let opStatus = 'code_ready';
      let cancelCalls = 0;

      await page.route('**/api/hosts', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          hosts: [
            { hostId: 'host-0', displayName: 'Dev PC', adapterType: 'copilot-cli', online: true, controlPlane: { copilotAuthDeviceLogin: true }, workspaceTree: [] },
            { hostId: 'host-1', displayName: 'Host B', adapterType: 'copilot-cli', online: true, controlPlane: { copilotAuthDeviceLogin: true }, workspaceTree: [] },
          ],
        }),
      }));
      await page.route('**/api/copilot-auth/hosts/host-0/login', (route) => route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ operationId: opId, expiresAt: new Date(Date.now() + 60000).toISOString() }),
      }));
      await page.route(`**/api/copilot-auth/operations/${opId}`, (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          operationId: opId,
          hostId: 'host-0',
          status: opStatus,
          ...(opStatus === 'code_ready' ? { verificationUri: pollUri, userCode: 'ABCD-1234' } : {}),
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        }),
      }));
      await page.route(`**/api/copilot-auth/hosts/host-0/operations/${opId}/cancel`, (route) => {
        cancelCalls += 1;
        if (cancelCalls === 1) {
          opStatus = 'cancelled';
          return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'cancel_dispatch_failed' }) });
        }
        return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ operationId: opId, cancelRequested: true, cancelDelivered: true }) });
      });

      // 1) Explicit github authRequired must never render a Copilot login card even with auth wording.
      await page.evaluate(() => {
        const { state } = window.uxFixture;
        const h0 = state.hosts.find((h) => h.hostId === 'host-0');
        if (h0) {
          h0.displayName = 'Dev PC';
          h0.adapterType = 'copilot-cli';
          h0.online = true;
          h0.controlPlane = { copilotAuthDeviceLogin: true };
        }
        window.uxFixture.handleHubEvent({
          type: 'turn.error',
          hostId: 'host-0',
          sessionId: 'chat',
          turnId: 't_gh_only',
          payload: { message: 'HTTP 401 Unauthorized: authentication required', authRequired: { kind: 'github' } },
        });
        window.uxFixture.handleHubEvent({
          type: 'turn.error',
          hostId: 'host-0',
          sessionId: 'chat',
          turnId: 't_gh_legacy',
          payload: { message: 'You are not logged into any GitHub hosts. To use GitHub CLI, please run: gh auth login' },
        });
      });
      const card = page.locator('#messages .copilot-auth-card');
      assert.equal(await card.count(), 0);

      // 2) Phishing verification URI is rejected without rendering a link; cancel retries after 503 even though op is cancelled.
      await page.evaluate(() => {
        window.uxFixture.handleHubEvent({
          type: 'turn.error',
          hostId: 'host-0',
          sessionId: 'chat',
          turnId: 't_cop_sec',
          payload: { message: 'This session is not signed in.', authRequired: { kind: 'copilot' } },
        });
      });
      await card.waitFor();
      await card.getByRole('button', { name: '登录 Copilot', exact: true }).click();
      await advancePoll(page);
      await card.getByText(/无效的 Copilot 设备码/).waitFor();
      assert.equal(await card.locator('a[href]').count(), 0);

      pollUri = 'https://acme.ghe.com/login/device';
      await advancePoll(page);
      assert.equal(await card.getByRole('link', { name: '前往 GitHub 授权 ↗' }).getAttribute('href'), 'https://acme.ghe.com/login/device');

      await card.getByRole('button', { name: '取消', exact: true }).click();
      await card.getByText('正在取消，等待送达…', { exact: true }).waitFor();
      await advancePoll(page);
      await card.getByText('已取消登录', { exact: true }).waitFor();
      assert.equal(cancelCalls, 2);

      // 3) Handover to host-1 drops stale host-0 card; room session resolves aliased participant host.
      await page.evaluate(() => {
        const { state } = window.uxFixture;
        const chat = state.sessions.find((s) => s.sessionId === 'chat');
        chat.hostId = 'host-1';
        window.uxFixture.renderMessages();
      });
      assert.equal(await card.count(), 0);

      await page.evaluate(() => {
        const { state } = window.uxFixture;
        const chat = state.sessions.find((s) => s.sessionId === 'chat');
        chat.kind = 'room';
        chat.hostId = '';
        chat.participants = ['dev-alias'];
        chat.participantConfigs = { 'dev-alias': { hostId: 'host-0' } };
        state.messages = [{
          messageId: 'm_room_err',
          turnId: 't_room_1',
          role: 'system',
          status: 'failed',
          senderId: 'dev-alias',
          content: '⚠️ This session is not signed in.',
          authRequired: { kind: 'copilot' },
        }];
        window.uxFixture.renderMessages();
      });
      await card.waitFor();
      assert.equal(await card.getAttribute('aria-label'), 'Copilot CLI Dev PC');
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('Queued turn preserves and displays host queue reason text under 排队中 at 360px', async () => {
    const f = await fixture(360), { page } = f;
    try {
      await page.evaluate(() => {
        const { state } = window.uxFixture;
        state.messages = [{ messageId: 'm_q_1', turnId: 't_queued_1', role: 'user', content: '现在呢', seq: 1 }];
        state.sessionStreams.set('chat', {
          turnId: 't_queued_1',
          awaiting: true,
          queued: false,
          startedAt: Date.now(),
          text: '',
          tools: [],
          tool: '',
        });
        state.streamingTurnId = 't_queued_1';
        window.uxFixture.handleHubEvent({
          type: 'turn.tool',
          hostId: 'host-0',
          sessionId: 'chat',
          turnId: 't_queued_1',
          payload: { queued: true, queuePosition: 2, label: '排队中（等待宿主机空余执行名额）…' },
        });
        window.uxFixture.renderMessages();
      });
      const status = page.locator('#messages [data-live-stream-status]');
      await status.getByText('排队中', { exact: true }).waitFor();
      await status.locator('[data-live-queue-reason]').getByText('排队中（等待宿主机空余执行名额）…', { exact: true }).waitFor();
      assert.equal(await status.evaluate((el) => el.classList.contains('is-queued') && !el.classList.contains('is-waiting')), true);
      assert.equal(await page.locator('#messages .live-process-card').count(), 0, 'a queue status is not a tool group');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('Waiting turn status uses amber indicator and gentle pulse distinct from queued and active at 360px', async () => {
    const f = await fixture(360), { page } = f;
    try {
      await page.evaluate(() => {
        const { state } = window.uxFixture;
        const now = Date.now();
        state.messages = [{ messageId: 'm_w_1', turnId: 't_wait_1', role: 'user', content: '跑回测', seq: 1 }];
        state.sessionStreams.set('chat', {
          turnId: 't_wait_1',
          hostId: 'host-0',
          awaiting: false,
          queued: false,
          startedAt: now - 120000,
          lastProgressAt: now - 95000,
          text: '正在后台计算中…',
          tools: [],
          tool: '',
        });
        state.streamingTurnId = 't_wait_1';
        window.uxFixture.renderMessages();
      });
      const status = page.locator('#messages [data-live-stream-status]');
      await status.getByText('等待模型继续输出…', { exact: true }).waitFor();
      const waitingInfo = await status.evaluate((el) => {
        const pulse = el.querySelector('.activity-pulse');
        const duration = el.querySelector('[data-live-wait-duration]');
        const rootStyle = getComputedStyle(document.documentElement);
        const probe = document.createElement('span');
        probe.style.color = rootStyle.getPropertyValue('--attention').trim();
        document.body.appendChild(probe);
        const attentionRgb = getComputedStyle(probe).color;
        probe.remove();
        const pulseStyle = getComputedStyle(pulse);
        const durationStyle = getComputedStyle(duration);
        return {
          isWaiting: el.classList.contains('is-waiting'),
          isQueued: el.classList.contains('is-queued'),
          pulseBg: pulseStyle.backgroundColor,
          attentionRgb,
          pulseAnim: pulseStyle.animationName,
          durationHidden: duration.hidden,
          durationText: duration.textContent,
          durationBg: durationStyle.backgroundColor,
        };
      });
      assert.equal(waitingInfo.isWaiting, true);
      assert.equal(waitingInfo.isQueued, false);
      assert.equal(waitingInfo.pulseBg, waitingInfo.attentionRgb, 'waiting dot must use --attention color');
      assert.equal(waitingInfo.pulseAnim, 'activity-pulse', 'waiting dot must keep gentle pulse animation');
      assert.equal(waitingInfo.durationHidden, false);
      assert.match(waitingInfo.durationText, /^至少 /);
      assert.notEqual(waitingInfo.durationBg, 'rgba(0, 0, 0, 0)', 'waiting duration must render a tinted pill');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

      // Transition back to active clears waiting state
      await page.evaluate(() => {
        const { state } = window.uxFixture;
        const stream = state.sessionStreams.get('chat');
        stream.lastProgressAt = Date.now();
        window.uxFixture.renderMessages();
      });
      await status.getByText('进行中', { exact: true }).waitFor();
      assert.equal(await status.evaluate((el) => !el.classList.contains('is-waiting') && !el.classList.contains('is-queued')), true);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('Failed system event row stacks recovery actions below multiline strip without overflow at 360px', async () => {
    const f = await fixture(360), { page } = f;
    try {
      await page.evaluate(() => {
        const { state } = window.uxFixture;
        state.messages = [{
          messageId: 'm_sys_timeout_1',
          turnId: 't_stall_1',
          role: 'system',
          status: 'failed',
          content: '10 年 PIT 面板打分与 4Q/8Q/12Q 滚动队列回测（4 个对照臂）正在后台计算中，完成后第一时间汇报完整实证结果。 --- ⚠️ Copilot SDK 工具停滞超时（无输出或进展）（已保留失败前最后进展，可断点续跑）',
          recoveryMeta: { canResume: true, paused: false, reason: 'timeout' },
          seq: 1,
        }];
        window.uxFixture.renderMessages();
      });
      const row = page.locator('#messages .system-event-row');
      const strip = row.locator('.system-event-strip');
      const actions = row.locator('.system-event-actions');
      const resumeBtn = actions.locator('[data-queue-recover="resume_interrupted"]');
      await resumeBtn.waitFor();
      const layout = await page.evaluate(() => {
        const stripRect = document.querySelector('#messages .system-event-strip').getBoundingClientRect();
        const actionsRect = document.querySelector('#messages .system-event-actions').getBoundingClientRect();
        const btnRect = document.querySelector('#messages [data-queue-recover="resume_interrupted"]').getBoundingClientRect();
        return {
          stripBottom: stripRect.bottom,
          stripRight: stripRect.right,
          actionsTop: actionsRect.top,
          btnLeft: btnRect.left,
          btnRight: btnRect.right,
          btnHeight: btnRect.height,
          innerWidth: window.innerWidth,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.equal(layout.overflow, false, '360px viewport must have zero horizontal overflow');
      assert.ok(layout.actionsTop >= layout.stripBottom - 0.5, 'recovery actions must stack below the system strip');
      assert.ok(layout.stripRight <= layout.innerWidth + 0.5, 'system strip must stay within viewport');
      assert.ok(layout.btnLeft >= 0 && layout.btnRight <= layout.innerWidth + 0.5, 'recovery button must stay within viewport');
      assert.ok(layout.btnHeight <= 44, `recovery button must stay compact, got ${layout.btnHeight}px`);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('Long silent tool shows pre-stall hint with data-silent-warn without overflow at 360px and clears on progress', async () => {
    const f = await fixture(360), { page } = f;
    try {
      await page.evaluate(() => {
        const { state } = window.uxFixture;
        const now = Date.now();
        state.messages = [{ messageId: 'm_silent_1', turnId: 't_silent_1', role: 'user', content: '跑长回测', seq: 1 }];
        state.sessionStreams.set('chat', {
          turnId: 't_silent_1',
          hostId: 'host-0',
          awaiting: false,
          queued: false,
          startedAt: now - 16 * 60000,
          lastProgressAt: now - (15 * 60000 + 2000),
          text: '',
          totalCount: 1,
          tools: [{ id: 'tool_1', name: 'run_backtest', label: 'run_backtest', status: 'running' }],
          tool: 'run_backtest',
        });
        state.streamingTurnId = 't_silent_1';
        window.uxFixture.renderMessages();
      });
      const freshness = page.locator('#messages [data-live-stream-status] [data-live-freshness]');
      await freshness.waitFor({ state: 'visible' });
      const warnState = await freshness.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          text: el.textContent,
          silentWarn: el.dataset.silentWarn || null,
          hidden: el.hidden,
          right: rect.right,
          innerWidth: window.innerWidth,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.match(warnState.text, /^静默 15m \d{2}s · 后台计算中$/);
      assert.equal(warnState.silentWarn, '1');
      assert.equal(warnState.hidden, false);
      assert.equal(warnState.overflow, false, '360px viewport must have zero horizontal overflow');
      assert.ok(warnState.right <= warnState.innerWidth + 0.5, 'freshness hint must stay within 360px viewport');

      // Short silence (2m) keeps plain duration and clears data-silent-warn
      await page.evaluate(() => {
        const stream = window.uxFixture.state.sessionStreams.get('chat');
        stream.lastProgressAt = Date.now() - 2 * 60000;
        window.uxFixture.renderMessages();
      });
      const shortState = await freshness.evaluate((el) => ({
        text: el.textContent,
        silentWarn: el.dataset.silentWarn || null,
        hidden: el.hidden,
      }));
      assert.match(shortState.text, /^静默 2m \d{2}s$/);
      assert.equal(shortState.silentWarn, null);
      assert.equal(shortState.hidden, false);

      // Resumed progress hides freshness indicator and clears data-silent-warn
      await page.evaluate(() => {
        const stream = window.uxFixture.state.sessionStreams.get('chat');
        stream.lastProgressAt = Date.now();
        window.uxFixture.renderMessages();
      });
      const clearedState = await freshness.evaluate((el) => ({
        text: el.textContent,
        silentWarn: el.dataset.silentWarn || null,
        hidden: el.hidden,
      }));
      assert.equal(clearedState.text, '');
      assert.equal(clearedState.silentWarn, null);
      assert.equal(clearedState.hidden, true);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test('Device Control UI renders online StackChan popover and sends bind_session at 360px without overflow', async () => {
    for (const width of [360, 1280]) {
      const f = await fixture(width), { page } = f;
      try {
        const postedCommands = [];
        await page.route('**/api/devices', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            devices: [{
              deviceId: 'dell-7400',
              hostId: 'home-dell-7400-copilot',
              displayName: 'Dell 7400 StackChan',
              online: true,
              connectedHardware: [{ id: 'sc_01', mode: 'manual', listening: false, lastSeenAt: '2026-12-27T00:00:00.000Z' }],
              version: '0.1.0',
              speechProvider: 'azure',
              activeSession: { sessionId: 'old-session', alias: '客厅助手' },
              werewolf: { active: true, round: 3 },
              lanUrl: 'http://192.168.1.50:8765',
              telemetry: {
                turns: 4, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 3,
                lastTurn: {
                  sttMs: 230, agentTtftMs: 310, agentTotalMs: 760, ttsFirstMs: 210, ttfaMs: 720, totalMs: 1480,
                  ok: true, model: 'gemini-4-neon', speedPreset: 'fast', executionMode: 'no_tools', reasoningEffort: 'none',
                  streamed: true, spokenSentences: 2, updatedAt: '2026-12-28T04:59:55.000Z',
                },
              },
              diagnostics: {
                audioFrontend: { highpassHz: 80, denoiseAvailable: true, denoiseBackend: 'gtcrn', vadAvailable: true, vadBackend: 'silero' },
                asrTelemetry: {
                  total: 4, ok: 4, failed: 0, fallbacks: 0, emptyCount: 0,
                  byProvider: {
                    'volcengine:seed-asr-2.0': {
                      provider: 'volcengine', model: 'seed-asr-2.0', total: 4, ok: 4, failed: 0, fallbacks: 0,
                      ttftMs: { count: 4, p50: 110, p90: 180, avg: 125 },
                      e2fMs: { count: 4, p50: 230, p90: 340, avg: 255 },
                    },
                  },
                },
                e2eTelemetry: {
                  total: 4, ok: 4, failed: 0, streamedCount: 3, toolTurnCount: 1,
                  series: {
                    denoiseMs: { count: 4, p50: 12, p90: 16, avg: 13 },
                    sttMs: { count: 4, p50: 230, p90: 340, avg: 255 },
                    agentTtftMs: { count: 4, p50: 420, p90: 680, avg: 490 },
                    agentTotalMs: { count: 4, p50: 980, p90: 1520, avg: 1090 },
                    ttsFirstMs: { count: 4, p50: 210, p90: 310, avg: 235 },
                    ttfaMs: { count: 4, p50: 890, p90: 1280, avg: 970 },
                    totalMs: { count: 4, p50: 1860, p90: 2450, avg: 1980 },
                  },
                  byModel: {
                    'gemini-4-neon': {
                      model: 'gemini-4-neon', total: 4, ok: 4, failed: 0,
                      agentTtftMs: { count: 4, p50: 420, p90: 680, avg: 490 },
                      agentTotalMs: { count: 4, p50: 980, p90: 1520, avg: 1090 },
                      ttfaMs: { count: 4, p50: 890, p90: 1280, avg: 970 },
                      totalMs: { count: 4, p50: 1860, p90: 2450, avg: 1980 },
                    },
                  },
                  byTtsProvider: {
                    volcengine: {
                      provider: 'volcengine', total: 4, ok: 4, failed: 0, streamedCount: 3,
                      ttsFirstMs: { count: 4, p50: 210, p90: 310, avg: 235 },
                      ttsTotalMs: { count: 4, p50: 760, p90: 980, avg: 810 },
                    },
                  },
                  byPreset: {
                    fast: {
                      preset: 'fast', total: 2, ok: 2, failed: 0,
                      agentTtftMs: { count: 2, p50: 310, p90: 380, avg: 345 },
                      ttfaMs: { count: 2, p50: 720, p90: 840, avg: 780 },
                      totalMs: { count: 2, p50: 1480, p90: 1620, avg: 1550 },
                    },
                    balanced: {
                      preset: 'balanced', total: 1, ok: 1, failed: 0,
                      agentTtftMs: { count: 1, p50: 420, p90: 420, avg: 420 },
                      ttfaMs: { count: 1, p50: 890, p90: 890, avg: 890 },
                      totalMs: { count: 1, p50: 1860, p90: 1860, avg: 1860 },
                    },
                    deep: {
                      preset: 'deep', total: 1, ok: 1, failed: 0,
                      agentTtftMs: { count: 1, p50: 680, p90: 680, avg: 680 },
                      ttfaMs: { count: 1, p50: 1280, p90: 1280, avg: 1280 },
                      totalMs: { count: 1, p50: 2450, p90: 2450, avg: 2450 },
                    },
                  },
                  recent: [{
                    ts: '2026-12-28T04:59:55.000Z', ok: true, asrProvider: 'volcengine', model: 'gemini-4-neon',
                    speedPreset: 'fast', executionMode: 'no_tools', reasoningEffort: 'none', ttsProvider: 'volcengine',
                    sttMs: 230, agentTotalMs: 980, ttfaMs: 890, totalMs: 1860,
                  }],
                },
                lastDiagnostics: {
                  lastSttError: {
                    stage: 'stt',
                    provider: 'volcengine',
                    status: 502,
                    upstreamStatus: 403,
                    code: '45000030',
                    message: 'resource not granted',
                    userMessage: '火山豆包实时语音识别鉴权未通过',
                    hint: '请前往「设置 → 云能力密钥」检查火山豆包 API Key',
                    at: '2026-12-28T11:00:00.000Z',
                  },
                  lastTtsError: {
                    stage: 'tts',
                    provider: 'azure',
                    status: 401,
                    code: 'AZURE_UNAUTHORIZED',
                    message: '401 Unauthorized',
                    userMessage: 'Azure 语音合成密钥已失效',
                    hint: '请前往「设置 → 云能力密钥」重新配置',
                    at: '2026-12-28T11:01:00.000Z',
                  },
                  lastTurnError: null,
                  lastError: 'Azure 语音合成密钥已失效',
                },
                hardwareHealth: {
                  updatedAt: '2026-12-28T11:02:00.000Z',
                  wifiRssi: -81,
                  wifiSignal: 'weak',
                  wifiChannel: 6,
                  batteryLevel: 76,
                  batteryCharging: false,
                  batteryDischarging: true,
                  resetReason: 'poweron',
                  resetReasonCode: 1,
                  uptimeS: 3840,
                  minFreeHeap: 126976,
                  lanPingRttMs: 18,
                  lanPingLossPct: 30,
                  counts24h: { otaChecks: 4, pingTimeouts: 3, abnormalDisconnects: 2, relayShutdowns: 0, normalDisconnects: 0 },
                  diagnosis: { status: 'warn', code: 'wifi_weak', label: 'Wi-Fi 弱信号', summary: 'Wi-Fi -81 dBm · LAN Ping 丢包 30% · 24h 半开超时 3 次' },
                },
                availability: {
                  relay: {
                    startedAt: '2026-12-28T00:00:00.000Z',
                    onlinePct24h: 99.2,
                    observedWindowMs: 24 * 3600_000,
                    offlineCount24h: 1,
                    offlineMs24h: 600_000,
                    counts24h: { networkOrSleep: 1, programCrash: 0, hotUpdate: 1, processRestarted: 0 },
                    lastRecovery: {
                      recoveredAt: '2026-12-28T10:30:00.000Z',
                      offlineDurationMs: 600_000,
                      processRestarted: false,
                      reason: 'network_or_sleep',
                      category: 'network',
                    },
                  },
                  robot: {
                    currentState: 'connected',
                    connectedPct24h: 54.0,
                    reachablePct24h: 88.5,
                    observedWindowMs: 23 * 3600_000,
                    offlineCount24h: 2,
                    offlineMs24h: 3600_000,
                  },
                  primaryAttribution: {
                    category: 'network',
                    code: 'wifi_weak',
                    label: '网络问题',
                    summary: 'Wi-Fi 信号偏弱 (-81 dBm) · 中继网络/休眠离线 1 次（进程未崩溃）',
                  },
                },
              },
            }],
          }),
        }));
        await page.route('**/api/speech/capabilities', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            defaultProvider: 'azure',
            providers: {
              azure: {
                configured: true,
                region: 'eastus',
                defaultVoice: 'zh-CN-XiaoxiaoNeural',
                voices: [{ id: 'zh-CN-XiaoxiaoNeural', label: '晓晓（温暖自然 · 女）' }, { id: 'zh-CN-YunxiNeural', label: '云希（阳光青年 · 男）' }],
                operations: ['tts', 'stt', 'token'],
                capabilities: { realtimeAsr: true, stt: true, tts: true },
                verified: { ok: true, checkedAt: '2026-12-28T10:00:00.000Z' },
              },
              volcengine: {
                configured: true,
                defaultVoice: 'multi_female_tuanzi_v3_uranus_bigtts',
                realtimeModel: 'seed-asr-realtime-2.0',
                voices: [{ id: 'multi_female_tuanzi_v3_uranus_bigtts', label: '团子 3.0（双向流式 · 甜美自然 · 女）' }, { id: 'multi_male_taocheng_v3_uranus_bigtts', label: '小天 3.0（双向流式 · 清朗自然 · 男）' }],
                operations: ['token'],
                capabilities: { realtimeAsr: true, tts: false },
                verified: { ok: true, checkedAt: '2026-12-28T10:00:00.000Z' },
              },
            },
          }),
        }));
        await page.route('**/api/sessions', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessions: [
              { sessionId: 's_chief_1', hostId: 'home-dsh', title: '总管 Chief' },
              { sessionId: 'chat', hostId: 'home-dsh', title: '主会话' },
              { sessionId: 'wo_noise', hostId: 'home-dsh', workOrderId: 'wo_1', title: '[派单] 噪音会话' },
            ],
          }),
        }));
        await page.route('**/api/hosts', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            hosts: [
              {
                hostId: 'home-dsh',
                displayName: 'Home DSH',
                adapterType: 'dsh',
                osPlatform: 'linux',
                online: true,
                models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { id: 'deepseek-v4', name: 'DeepSeek V4' }],
              },
              {
                hostId: 'work-copilot',
                displayName: 'Work Copilot',
                adapterType: 'copilot-cli',
                osPlatform: 'win32',
                online: true,
                models: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' }],
              },
            ],
          }),
        }));
        await page.route('**/api/devices/dell-7400/command', (route) => {
          postedCommands.push(route.request().postDataJSON());
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true }),
          });
        });
        const ttsRequests = [];
        const sttRequests = [];
        await page.route('**/api/speech/tts', (route) => {
          ttsRequests.push(route.request().postDataJSON());
          const wav = Buffer.alloc(44 + 3200);
          wav.write('RIFF', 0);
          wav.writeUInt32LE(36 + 3200, 4);
          wav.write('WAVE', 8);
          wav.write('fmt ', 12);
          wav.writeUInt32LE(16, 16);
          wav.writeUInt16LE(1, 20);
          wav.writeUInt16LE(1, 22);
          wav.writeUInt32LE(16000, 24);
          wav.writeUInt32LE(32000, 28);
          wav.writeUInt16LE(2, 32);
          wav.writeUInt16LE(16, 34);
          wav.write('data', 36);
          wav.writeUInt32LE(3200, 40);
          return route.fulfill({
            status: 200,
            contentType: 'audio/wav',
            headers: { 'X-Speech-Provider': 'azure', 'X-Speech-Latency-Ms': '145' },
            body: wav,
          });
        });
        await page.route('**/api/speech/stt', (route) => {
          const body = route.request().postDataJSON();
          sttRequests.push(body);
          const p = String(body.provider || 'azure').trim().toLowerCase();
          if (p === 'volcengine') {
            return route.fulfill({
              status: 400,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                code: 'UNSUPPORTED_OPERATION',
                provider: 'volcengine',
                error: '火山豆包仅支持流式实时 ASR（WebSocket），不支持 REST /api/speech/stt。',
              }),
            });
          }
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              provider: 'azure',
              text: '你好小智，今天天气怎么样，帮我看看桌上有什么。',
              confidence: 0.96,
              latencyMs: 420,
              segments: [],
              speakerCount: 1,
              formattedText: '你好小智，今天天气怎么样，帮我看看桌上有什么。',
            }),
          });
        });

        await page.evaluate(() => window.DeviceControlUi.refresh());
        if (width <= 768) {
          await page.locator('#menu-btn').click();
          await page.waitForFunction(() => document.querySelector('#sidebar')?.classList.contains('open'));
        }
        const devToggle = page.locator('[data-sidebar-disclosure="devices"]');
        if (await devToggle.getAttribute('aria-expanded') === 'false') await devToggle.click();
        const deviceRow = page.locator('.devices-section .sidebar-device-row[data-device-id="dell-7400"]');
        await deviceRow.waitFor({ state: 'visible' });
        assert.equal(await deviceRow.evaluate((el) => el.classList.contains('is-online')), true);

        await page.route('**/api/sessions/old-session/messages*', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            messages: [
              { role: 'user', content: '你好小机器人', createdAt: '2026-12-27T12:00:00.000Z' },
              { role: 'assistant', content: '你好！我已经连上你的 Agent 了。', createdAt: '2026-12-27T12:00:02.000Z' },
            ],
          }),
        }));
        await deviceRow.click();
        const modal = page.locator('#device-workspace-view');
        const popover = page.locator('#device-control-popover');
        await modal.waitFor({ state: 'visible' });
        await popover.waitFor({ state: 'visible' });
        assert.equal(await page.locator('#messages-stage').evaluate((el) => el.classList.contains('hidden')), true);
        await popover.getByText('Dell 7400 StackChan', { exact: true }).waitFor();
        await popover.getByText('在线', { exact: true }).waitFor();
        await popover.getByText('已连 1 台 StackChan', { exact: true }).waitFor();
        await popover.getByText('v0.1.0', { exact: true }).waitFor();
        await popover.getByText('会话：客厅助手', { exact: true }).waitFor();
        await popover.getByText('狼人杀第 3 轮', { exact: true }).waitFor();
        await popover.getByText('语音口令清单（7 项本地快指令 + 自然语言）', { exact: true }).waitFor();
        await popover.getByText('语音链路：ASR Azure（待对话） · TTS Azure（待对话）', { exact: true }).waitFor();

        // Non-clobbering diagnostic error banner renders both ASR and TTS errors cleanly
        const diagAlert = popover.locator('.dc-diag-alert[data-device-diagnostics="dell-7400"]');
        await diagAlert.waitFor({ state: 'visible' });
        await diagAlert.locator('[data-diag-stage="lastSttError"]').getByText('ASR 识别', { exact: true }).waitFor();
        await diagAlert.locator('[data-diag-stage="lastSttError"]').getByText('火山豆包实时语音识别鉴权未通过', { exact: true }).waitFor();
        await diagAlert.locator('[data-diag-stage="lastSttError"]').getByText('请前往「设置 → 云能力密钥」检查火山豆包 API Key', { exact: true }).waitFor();
        await diagAlert.locator('[data-diag-stage="lastTtsError"]').getByText('TTS 播报', { exact: true }).waitFor();
        await diagAlert.locator('[data-diag-stage="lastTtsError"]').getByText('Azure 语音合成密钥已失效', { exact: true }).waitFor();
        await diagAlert.locator('[data-diag-stage="lastTtsError"]').getByText('请前往「设置 → 云能力密钥」重新配置', { exact: true }).waitFor();

        // 4-tab bar renders on StackChan card; default 'quick' tab has speed preset, safe volume stepper, quick actions, and cheat sheet
        const tabBar = popover.locator('[data-device-tab-bar="dell-7400"]');
        await tabBar.waitFor({ state: 'visible' });
        const stageLink = popover.getByRole('link', { name: '副屏', exact: true });
        assert.equal(await stageLink.getAttribute('href'), 'http://192.168.1.50:8765/stage');
        assert.equal(await stageLink.getAttribute('rel'), 'noopener noreferrer');

        // Single unified voice mode: no 3-tier speed preset switcher row or preset pill
        assert.equal(await popover.locator('[data-device-speed-preset-btn]').count(), 0);
        assert.equal(await popover.locator('.device-badges .device-pill.is-preset').count(), 0);

        // Touch-safe volume stepper: no accidental range slider, explicit -/+/静音 controls
        assert.equal(await popover.locator('[data-device-volume-slider]').count(), 0);
        await popover.locator('[data-device-volume-control]').waitFor({ state: 'visible' });
        await popover.locator('[data-device-volume-dec]').click();
        await popover.getByText('已下发音量调整 (65%)', { exact: true }).waitFor();

        // Expand voice command cheat sheet and verify its open state survives background refresh()
        const cheat = popover.locator('[data-voice-command-cheat-sheet]');
        assert.equal(await cheat.count(), 1);
        await cheat.locator('summary').click();
        await cheat.getByText('第一层 · 本地快指令（短句 ≤16 字，毫秒响应）', { exact: true }).waitFor();
        await cheat.getByText('新开对话', { exact: true }).waitFor();
        await page.evaluate(() => window.DeviceControlUi.refresh());
        assert.equal(await cheat.evaluate((el) => el.open), true, `${width}px cheat sheet open state must survive refresh`);

        // Switch to 'voiceprint' tab: opens directly (defaultOpen=true) and survives refresh()
        await tabBar.locator('[data-device-tab="voiceprint"]').click();
        const vpSection = popover.locator('[data-voiceprint-section="1"]');
        await vpSection.waitFor({ state: 'visible' });
        assert.equal(await vpSection.evaluate((el) => el.open), true, `${width}px voiceprint section should default open in dedicated tab`);
        await page.evaluate(() => window.DeviceControlUi.refresh());
        assert.equal(await popover.locator('[data-voiceprint-section="1"]').evaluate((el) => el.open), true, `${width}px voiceprint section must stay open after refresh`);
        await verifyOwnerVoiceprintControls(page, vpSection);

        // Switch to 'config' (大脑与语音) tab
        await tabBar.locator('[data-device-tab="config"]').click();
        const asrSelect = popover.locator('[data-device-asr-select]');
        await asrSelect.waitFor({ state: 'visible' });
        const relayHostOptionTexts = await popover.locator('[data-device-relay-host-select]').evaluate((el) => [...el.options].map((opt) => ({ value: opt.value, text: opt.textContent })));
        assert.equal(relayHostOptionTexts[0]?.value, '');
        const relayOptionTexts = await popover.locator('[data-device-relay-mode-select]').evaluate((el) => [...el.options].map((opt) => ({ value: opt.value, text: opt.textContent })));
        assert.deepEqual(relayOptionTexts, [
          { value: 'auto', text: '自动（同网/公网）' },
          { value: 'lan', text: '仅局域网' },
          { value: 'cloud', text: '强制公网' },
        ]);
        assert.equal(await popover.locator('[data-device-tts-select]').count(), 0);
        assert.equal(await asrSelect.inputValue(), 'azure');
        const asrOptMeta = await asrSelect.evaluate((el) => [...el.options].map((opt) => ({ value: opt.value, text: opt.textContent })));
        assert.deepEqual(asrOptMeta.map((o) => o.value), ['volcengine', 'azure']);
        assert.equal(asrOptMeta.find((o) => o.value === 'volcengine')?.text, '火山豆包实时 ASR (seed-asr-realtime-2.0)');
        assert.equal(asrOptMeta.find((o) => o.value === 'azure')?.text, 'Azure 语音识别');
        const initialVoiceTexts = await popover.locator('[data-device-voice-select]').evaluate((el) => [...el.options].map((opt) => opt.textContent));
        assert.equal(initialVoiceTexts.some((t) => t.includes('自动容灾')), false);

        const sessionSelect = popover.locator('[data-device-session-select]');
        await sessionSelect.waitFor({ state: 'visible' });
        const sessionValues = await sessionSelect.evaluate((el) => [...el.options].map((opt) => opt.value));
        assert.ok(sessionValues.includes('old-session'));
        assert.ok(sessionValues.includes('s_chief_1'));
        assert.equal(sessionValues.includes('wo_noise'), false);

        const layoutOk = await popover.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const controlsOk = [...el.querySelectorAll('.device-action-btn, .device-select, .dc-preset-btn, .dc-tab-btn')].every((ctrl) => {
            const r = ctrl.getBoundingClientRect();
            return r.height >= 30 && r.left >= rect.left - 0.5 && r.right <= rect.right + 0.5;
          });
          const labelsOk = [...el.querySelectorAll('.device-config-row')].every((row) => {
            const lbl = row.querySelector('.device-config-label');
            const ctrl = row.querySelector('.device-select, .device-volume-slider, .dc-preset-group, .dc-vol-group');
            if (!lbl || !ctrl) return true;
            return lbl.scrollWidth <= lbl.clientWidth + 1 && lbl.getBoundingClientRect().right <= ctrl.getBoundingClientRect().left + 0.5;
          });
          return document.documentElement.scrollWidth <= window.innerWidth + 1
            && rect.left >= 0 && rect.right <= window.innerWidth + 0.5
            && el.scrollWidth <= el.clientWidth + 1
            && controlsOk && labelsOk;
        });
        assert.equal(layoutOk, true, `Device Control popover must fit without overflow at ${width}px`);

        await asrSelect.selectOption('volcengine');
        await popover.getByText('已下发 ASR 识别引擎切换指令', { exact: true }).waitFor();

        // Ungranted Volcengine TTS voices are clearly marked and disabled while Azure voices stay selectable
        const voiceCapMeta = await popover.locator('[data-device-voice-select]').evaluate((el) => [...el.options].map((opt) => ({
          value: opt.value,
          text: opt.textContent,
          disabled: opt.disabled,
        })));
        const volcOpt = voiceCapMeta.find((o) => o.value === 'multi_female_tuanzi_v3_uranus_bigtts');
        const azureOpt = voiceCapMeta.find((o) => o.value === 'zh-CN-YunxiNeural');
        assert.ok(volcOpt?.text.includes('（未开通 TTS）'), 'Ungranted Volcengine TTS voice must be clearly marked');
        assert.equal(volcOpt?.disabled, true, 'Ungranted Volcengine TTS voice must be disabled');
        assert.equal(azureOpt?.disabled, false, 'Configured Azure TTS voice must remain enabled');

        // Selecting an enabled Azure voice binds ttsProvider=azure while preserving asrProvider=volcengine
        await popover.locator('[data-device-voice-select]').selectOption('zh-CN-YunxiNeural');
        await popover.getByText('已下发音色切换指令', { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `${width}px ungranted TTS layout overflow`);

        await popover.locator('[data-device-speed-slider]').evaluate((el) => {
          el.value = '1.25';
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await popover.getByText('已下发语速调整 (1.25x)', { exact: true }).waitFor();
        await popover.locator('[data-device-pitch-slider]').evaluate((el) => {
          el.value = '3';
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await popover.getByText('已下发音调调整 (+3st)', { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `${width}px speed/pitch sliders overflow`);

        const computeOptionLabels = await popover.locator('[data-device-compute-select]').evaluate((el) => [...el.options].map((opt) => opt.textContent));
        assert.ok(computeOptionLabels.some((t) => t.includes('Home DSH (DSH · Linux · 在线)')));
        assert.ok(computeOptionLabels.some((t) => t.includes('Work Copilot (Copilot · Windows · 在线)')));

        const applyFooterPos = await popover.evaluate((el) => {
          const sessionSelect = el.querySelector('[data-device-session-select]');
          const sessionRow = sessionSelect?.closest('.device-config-row');
          const pitchSlider = el.querySelector('[data-device-pitch-slider]');
          const footer = el.querySelector('[data-device-config-footer]');
          const applyBtn = footer?.querySelector('[data-device-apply-config-btn]');
          if (!sessionRow || !pitchSlider || !footer || !applyBtn) return null;
          return {
            applyInsideSessionRow: Boolean(sessionRow.querySelector('[data-device-apply-config-btn]')),
            footerBelowPitch: footer.getBoundingClientRect().top >= pitchSlider.getBoundingClientRect().bottom - 1,
          };
        });
        assert.deepEqual(applyFooterPos, {
          applyInsideSessionRow: false,
          footerBelowPitch: true,
        }, `应用配置 must sit in the full-form footer below pitch in config tab at ${width}px`);

        await popover.locator('[data-device-compute-select]').selectOption('home-dsh');
        await popover.locator('[data-device-config-footer-hint].is-dirty').getByText('有未应用的算力配置更改', { exact: true }).waitFor();
        await popover.locator('[data-device-model-select]').selectOption('gemini-4-neon');
        assert.equal(await popover.locator('[data-device-reasoning-select]').count(), 0);
        await popover.locator('[data-device-speed-preset-select]').selectOption('deep');
        await popover.locator('[data-device-context-select]').selectOption('long_context');
        assert.equal(await popover.locator('[data-device-tool-policy-select]').count(), 0);
        await popover.locator('[data-device-tool-policy-locked="safe_readonly"]').waitFor();
        await popover.locator('[data-device-session-select]').selectOption('s_chief_1');
        await popover.getByRole('button', { name: '应用配置', exact: true }).click();
        await popover.getByText('已下发算力大脑配置', { exact: true }).waitFor();
        assert.equal(await popover.locator('[data-device-config-footer-hint].is-dirty').count(), 0);

        // Switch back to 'quick' tab for bind_session
        await tabBar.locator('[data-device-tab="quick"]').click();
        assert.equal(await popover.locator('[data-device-speed-preset-btn]').count(), 0);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `${width}px quick tab overflow`);

        await popover.getByRole('button', { name: '绑定当前会话', exact: true }).click();
        await popover.getByText('已发送绑定指令', { exact: true }).waitFor();

        // Switch to 'diag' tab for ASR test and E2E telemetry
        await tabBar.locator('[data-device-tab="diag"]').click();
        // Inline ASR test panel honors real PR #1091 contract: Volcengine is Realtime-WS only (no REST /api/speech/stt)
        await popover.locator('[data-device-asr-test-btn="dell-7400"]').click();
        const asrPanel = popover.locator('[data-device-asr-test-panel="dell-7400"]');
        await asrPanel.waitFor({ state: 'visible' });
        const modeSelect = asrPanel.locator('[data-asr-test-mode="dell-7400"]');
        const modeOpts = await modeSelect.evaluate((el) => [...el.options].map((opt) => ({
          value: opt.value, text: opt.textContent, disabled: opt.disabled,
        })));
        const volcModeOpt = modeOpts.find((o) => o.value === 'volcengine');
        const cmpModeOpt = modeOpts.find((o) => o.value === 'compare');
        const azModeOpt = modeOpts.find((o) => o.value === 'azure');
        assert.equal(volcModeOpt?.disabled, true, 'Volcengine REST STT mode must be disabled');
        assert.ok(volcModeOpt?.text.includes('实时 WS'), 'Volcengine option must explain Realtime WS');
        assert.equal(cmpModeOpt?.disabled, true, 'A/B compare must be disabled when Volcengine lacks REST STT');
        assert.ok(cmpModeOpt?.text.includes('无 REST STT'), 'Compare option must explain missing REST STT');
        assert.equal(azModeOpt?.disabled, false, 'Azure REST STT mode must remain enabled');

        // In 'current' mode while device asrProvider === 'volcengine', loopback explains Realtime-WS without issuing HTTP 400
        await modeSelect.selectOption('current');
        await asrPanel.locator('[data-asr-test-loopback="dell-7400"]').click();
        await asrPanel.getByText('当前设备使用火山豆包实时 ASR（WebSocket），不支持 REST 测试', { exact: false }).waitFor();
        assert.equal(sttRequests.length, 0, 'Must never fire doomed volcengine REST STT request');
        assert.equal(ttsRequests.length, 0, 'Must not waste TTS call when target lacks REST STT');

        // Switching to Azure mode runs clean REST WAV loopback against Azure only
        await modeSelect.selectOption('azure');
        await asrPanel.locator('[data-asr-test-loopback="dell-7400"]').click();
        await asrPanel.getByText('合成环回 ASR 测试完成', { exact: true }).waitFor();
        assert.equal(ttsRequests.length, 1);
        assert.equal(ttsRequests[0].provider, 'azure');
        assert.equal(ttsRequests[0].outputFormat, 'wav');
        assert.deepEqual(sttRequests.map((r) => r.provider), ['azure']);
        assert.equal(await asrPanel.locator('.dt-result-item').count(), 1);
        assert.equal(await asrPanel.getByText('字准 100%', { exact: true }).count(), 1);
        assert.equal(await asrPanel.locator('audio.dt-audio-preview').count(), 1);

        // Collapsible E2E telemetry dashboard renders P50/P90, noise filter, byPreset, ASR, Model & TTS comparisons without overflow
        const telPanel = popover.locator('[data-device-telemetry-panel="dell-7400"]');
        await telPanel.waitFor({ state: 'visible' });
        await telPanel.locator('summary').click();
        await telPanel.getByText('滤噪 3', { exact: true }).waitFor();
        const hwCard = telPanel.locator('[data-hardware-health-section="1"]');
        await hwCard.waitFor({ state: 'visible' });
        await hwCard.getByText('Wi-Fi 弱信号', { exact: true }).waitFor();
        await hwCard.getByText('-81 dBm', { exact: true }).waitFor();
        await hwCard.getByText('76%', { exact: true }).waitFor();
        await hwCard.getByText('poweron (上电)', { exact: true }).waitFor();
        const availCard = telPanel.locator('[data-availability-section="1"]');
        await availCard.waitFor({ state: 'visible' });
        await availCard.getByText('99.2%', { exact: true }).waitFor();
        await availCard.getByText('88.5%', { exact: true }).waitFor();
        await availCard.getByText('最近中继恢复：网络/休眠（进程未崩溃）', { exact: true }).waitFor();
        await telPanel.getByText('全链路统计（P50 / P90）', { exact: true }).waitFor();
        await telPanel.getByText('ASR 引擎对比', { exact: true }).waitFor();
        await telPanel.getByText('预设模式实测对比（快速 / 均衡 / 深入思考）', { exact: true }).waitFor();
        await telPanel.getByText('预设 · 快速', { exact: true }).waitFor();
        await telPanel.getByText('预设 · 均衡', { exact: true }).waitFor();
        await telPanel.getByText('预设 · 深入思考', { exact: true }).waitFor();
        await telPanel.getByText('Agent 模型 & TTS 对比', { exact: true }).waitFor();
        await telPanel.getByText('最近对话轮次', { exact: true }).waitFor();
        await telPanel.getByText('[快速]', { exact: false }).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `${width}px ASR test & E2E telemetry overflow`);

        // Background chat polling removing .hidden from #composer-wrap must not bleed into Device Workspace
        const composerHidden = await page.evaluate(() => {
          const wrap = document.getElementById('composer-wrap');
          wrap?.classList.remove('hidden');
          return wrap ? getComputedStyle(wrap).display === 'none' : true;
        });
        assert.equal(composerHidden, true, `${width}px composer-wrap stayed hidden inside Device Workspace`);

        assert.deepEqual(postedCommands, [
          { action: 'set_volume', payload: { volume: 65 } },
          { action: 'set_speech_provider', payload: { asrProvider: 'volcengine', ttsProvider: 'azure' } },
          { action: 'set_speech_provider', payload: { asrProvider: 'volcengine', ttsProvider: 'azure', voice: 'zh-CN-YunxiNeural' } },
          { action: 'set_speech_provider', payload: { speed: 1.25 } },
          { action: 'set_speech_provider', payload: { pitch: 3 } },
          {
            action: 'bind_compute',
            payload: {
              hostId: 'home-dsh',
              sessionId: 's_chief_1',
              model: 'gemini-4-neon',
              reasoningEffort: 'high',
              contextTier: 'long_context',
              toolPolicy: 'safe_readonly',
              speedPreset: 'deep',
            },
          },
          { action: 'bind_session', payload: { sessionId: 'chat' } },
        ]);

        // Duplicated mini-chat pane is removed; native session renders #device-session-bar instead
        assert.equal(await popover.locator('.dw-live-pane').count(), 0);
        await page.keyboard.press('Escape');
        await modal.waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(() => document.querySelector('.chat-main')?.classList.contains('is-device-workspace') === false), true, `${width}px Escape clears is-device-workspace`);
        const stackchanBar = page.locator('#device-session-bar');
        await stackchanBar.waitFor({ state: 'visible' });
        await stackchanBar.getByText('Dell 7400 StackChan', { exact: true }).waitFor();
        await stackchanBar.locator('[data-device-session-settings]').click();
        await stackchanBar.locator('[data-device-session-drawer="dell-7400"]').waitFor({ state: 'visible' });
        await page.evaluate(() => { window.DeviceControlUi?.open?.({ deviceId: 'pi-living-room' }); });
        await modal.waitFor({ state: 'visible' });
        assert.equal(await page.evaluate(() => document.querySelector('.chat-main')?.classList.contains('is-device-workspace') === true), true);
        await page.evaluate(() => window.uxFixture.selectSession('chat'));
        await modal.waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(() => document.querySelector('.chat-main')?.classList.contains('is-device-workspace') === false), true, `${width}px selectSession clears is-device-workspace`);
        assert.deepEqual(f.errors, []);
        assert.deepEqual(f.browserErrors.console, []);
      } finally { await f.close(); }
    }
  });

  test('Device Control UI sidebar Devices section opens onboarding and camera device card at 360px without overflow', async () => {
    for (const width of [360, 390, 1280]) {
      const f = await fixture(width), { page } = f;
      try {
        let deviceList = [];
        const postedCommands = [];
        await page.route('**/api/devices', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ devices: deviceList }),
        }));
        await page.route('**/api/speech/capabilities', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, defaultProvider: 'auto', providers: { azure: { configured: false }, volcengine: { configured: false } } }),
        }));
        await page.route('**/api/sessions', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ sessions: [{ sessionId: 'chat', title: '主会话' }] }),
        }));
        await page.route('**/api/devices/cam-usb-01/command', (route) => {
          postedCommands.push(route.request().postDataJSON());
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        });

        await page.evaluate(() => window.DeviceControlUi.refresh());
        if (width <= 768) {
          await page.locator('#menu-btn').click();
          await page.waitForFunction(() => document.querySelector('#sidebar')?.classList.contains('open'));
        }
        const devicesSec = page.locator('.devices-section');
        await devicesSec.waitFor({ state: 'visible' });
        const expectedLabel = await page.evaluate(() => (document.documentElement.lang === 'en' ? 'Devices' : '外设'));
        assert.equal(await devicesSec.locator('.sidebar-section-title').textContent(), expectedLabel);
        const devicesToggle = devicesSec.locator('[data-sidebar-disclosure="devices"]');
        if (await devicesToggle.getAttribute('aria-expanded') === 'false') await devicesToggle.click();
        await devicesSec.locator('.sidebar-device-type-group[data-device-type="stackchan"]').waitFor({ state: 'visible' });
        await devicesSec.locator('.sidebar-device-type-group[data-device-type="camera"]').waitFor({ state: 'visible' });

        await devicesSec.locator('.sidebar-section-header .room-create-btn').click();
        const modal = page.locator('#device-workspace-view');
        const popover = page.locator('#device-control-popover');
        await modal.waitFor({ state: 'visible' });
        await popover.waitFor({ state: 'visible' });
        if (width <= 768) {
          assert.equal(await page.evaluate(() => document.querySelector('#sidebar')?.classList.contains('open')), false);
        }
        await popover.getByText('暂无在线外设 — 支持接入多台 StackChan 机器人、USB/山狗/笔记本摄像头与联动副屏', { exact: true }).waitFor();
        const gwInput = popover.locator('[data-device-gateway-url]');
        await gwInput.fill('https://robot.example.test');
        const generatedPrompt = await page.evaluate(() => window.DeviceControlUi.buildStackChanSetupPrompt('https://robot.example.test'));
        assert.match(generatedPrompt, /https:\/\/robot\.example\.test\/xiaozhi\/ota\//);
        assert.match(generatedPrompt, /idf\.py build flash/);
        await popover.locator('[data-copy-stackchan-prompt]').waitFor({ state: 'visible' });
        await popover.locator('[data-copy-camera-prompt]').waitFor({ state: 'visible' });

        deviceList = [
          {
            deviceId: 'stackchan-study',
            kind: 'stackchan',
            displayName: '书房 StackChan',
            online: true,
            hardwareConnected: true,
            version: '0.1.0',
          },
          {
            deviceId: 'stackchan-living',
            kind: 'stackchan',
            displayName: '客厅 StackChan',
            online: true,
            connectedHardware: [],
            version: '0.1.0',
          },
          {
            deviceId: 'cam-usb-01',
            kind: 'camera',
            displayName: '书房 USB 摄像头',
            online: true,
            hardwareConnected: true,
            version: '0.1.0',
            activeSession: { sessionId: 'chat', alias: '主会话' },
          },
          {
            deviceId: 'rover-01',
            kind: 'mobile_robot',
            displayName: '微雪越野小车',
            online: true,
            hardwareConnected: true,
            hardwareReachable: true,
            connectedHardware: [{ id: 'chassis', mode: 'wifi-http' }],
            diagnostics: {
              hardwareHealth: {
                batteryLevel: 62,
                battery: { level: 62 },
                packVoltageV: 11.42,
                tempC: 21.3,
                uptimeS: 3660,
                imu: { roll: -18.5, pitch: -21.2, yaw: -120 },
                moving: false,
              },
            },
            version: '0.1.0',
          },
        ];
        await page.evaluate(() => window.DeviceControlUi.refresh());
        const stackchanGroup = devicesSec.locator('.sidebar-device-type-group[data-device-type="stackchan"]');
        assert.equal(await stackchanGroup.locator('.sidebar-device-row').count(), 2);
        // Clean borderless count shows total instances (2) + green online dot when >=1 hardware online
        assert.equal(await stackchanGroup.locator('.sidebar-device-type-count').textContent(), '2');
        assert.equal(await stackchanGroup.locator('.sidebar-device-type-dot').count(), 1);
        assert.equal(await stackchanGroup.locator('.sidebar-device-row[data-device-id="stackchan-study"]').evaluate((el) => el.classList.contains('is-online')), true);
        assert.equal(await stackchanGroup.locator('.sidebar-device-row[data-device-id="stackchan-living"]').evaluate((el) => el.classList.contains('is-standby')), true);
        // When an idle StackChan is confirmed LAN-reachable, it shows Standby (is-ready); when confirmed unreachable, Offline (is-offline)
        deviceList[1].hardwareReachable = true;
        await page.evaluate(() => window.DeviceControlUi.refresh());
        assert.equal(await stackchanGroup.locator('.sidebar-device-row[data-device-id="stackchan-living"]').evaluate((el) => el.classList.contains('is-ready')), true);
        deviceList[1].hardwareReachable = false;
        await page.evaluate(() => window.DeviceControlUi.refresh());
        assert.equal(await stackchanGroup.locator('.sidebar-device-row[data-device-id="stackchan-living"]').evaluate((el) => el.classList.contains('is-offline')), true);
        const camGroup = devicesSec.locator('.sidebar-device-type-group[data-device-type="camera"]');
        const camRow = camGroup.locator('.sidebar-device-row[data-device-id="cam-usb-01"]');
        assert.equal(await camRow.evaluate((el) => el.classList.contains('is-online')), true);
        const roverGroup = devicesSec.locator('.sidebar-device-type-group[data-device-type="mobile_robot"]');
        const roverRow = roverGroup.locator('.sidebar-device-row[data-device-id="rover-01"]');
        assert.equal(await roverRow.evaluate((el) => el.classList.contains('is-online')), true);
        // Both zh-CN and en sidebars render unified Online / 在线 across StackChan, Camera, and Mobile Robot (never Active / 对话中)
        const prevLang = await page.evaluate(() => window.SidebarI18n.getLanguage());
        for (const [lang, expectedOnline, expectedRoverType] of [
          ['zh-CN', '在线', '智能小车'],
          ['en', 'Online', 'Mobile Robot'],
        ]) {
          await page.evaluate((targetLang) => window.SidebarI18n.setLanguage(targetLang), lang);
          await page.evaluate(() => window.DeviceControlUi.refresh());
          assert.equal(await stackchanGroup.locator('.sidebar-device-row[data-device-id="stackchan-study"] .sidebar-device-meta').textContent(), expectedOnline);
          assert.equal(await camRow.locator('.sidebar-device-meta').textContent(), expectedOnline);
          assert.equal(await roverGroup.locator('.sidebar-device-type-name').textContent(), expectedRoverType);
          assert.equal(await roverRow.locator('.sidebar-device-meta').textContent(), expectedOnline);
        }
        await page.evaluate((lang) => window.SidebarI18n.setLanguage(lang), prevLang);
        await page.evaluate(() => window.DeviceControlUi.refresh());

        await page.keyboard.press('Escape');
        await modal.waitFor({ state: 'hidden' });
        if (width <= 768) {
          await page.locator('#menu-btn').click();
          await page.waitForFunction(() => document.querySelector('#sidebar')?.classList.contains('open'));
        }
        // Clicking a non-empty device type row toggles collapse/expand instead of opening onboarding
        await camGroup.locator('[data-device-type-trigger="camera"]').click();
        assert.equal(await camGroup.locator('.sidebar-device-row').count(), 0);
        assert.equal(await modal.isVisible(), false);
        await camGroup.locator('[data-device-type-trigger="camera"]').click();
        assert.equal(await camGroup.locator('.sidebar-device-row').count(), 1);
        // Clicking a mobile_robot device row opens the dedicated Rover Cockpit without StackChan tabs or onboarding
        await roverRow.click();
        await modal.waitFor({ state: 'visible' });
        const roverCard = popover.locator('[data-rover-workspace="rover-01"]');
        await roverCard.waitFor({ state: 'visible' });
        await roverCard.getByText('微雪越野小车', { exact: true }).waitFor();
        assert.equal(await roverCard.locator('[data-rover-presence-badge]').textContent(), '在线');
        assert.equal(await roverCard.locator('[data-rover-battery-bar]').count(), 1);
        assert.equal(await roverCard.locator('[data-rover-action="stop"]').count(), 1);
        assert.equal(await roverCard.locator('[data-rover-led]').count(), 0);
        assert.equal(await roverCard.locator('[data-rover-oled-input]').count(), 1);
        assert.equal(await popover.locator('[data-device-tab-bar]').count(), 0);
        assert.equal(await popover.locator('.device-setup-box').count(), 0);
        const roverLayoutOk = await roverCard.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return document.documentElement.scrollWidth <= window.innerWidth
            && rect.left >= 0 && rect.right <= window.innerWidth + 0.5
            && el.scrollWidth <= el.clientWidth + 1;
        });
        assert.equal(roverLayoutOk, true, `Rover cockpit must fit without overflow at ${width}px`);
        const roverPosted = [];
        let finishDrive, slowDrive = true;
        await page.route('**/api/devices/rover-01/command', async route => {
          const body = route.request().postDataJSON();
          roverPosted.push(body);
          if (body.action === 'drive' && slowDrive) {
            await new Promise(resolve => { finishDrive = resolve; });
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Late drive failure' }) });
          }
          return route.fulfill({ status: 202, contentType: 'application/json',
            body: JSON.stringify({ ok: true, deviceOnline: true, command: { commandId: `cmd_${body.action}` } }) });
        });
        await page.route('**/api/devices/rover-01/commands/*', route => {
          const commandId = new URL(route.request().url()).pathname.split('/').at(-1);
          const action = commandId.slice(4);
          return route.fulfill({ status: 200, contentType: 'application/json',
            body: JSON.stringify({ deviceId: 'rover-01', commandId, action, status: 'completed',
              result: { commandId, action, ok: true, data: { stopped: true } } }) });
        });
        const roverStatus = roverCard.locator('[data-rover-status]');
        const forward = roverCard.locator('[data-rover-action="forward"]');
        await forward.click();
        await page.waitForFunction(() => RoverWorkspaceUi.isInteractiveBusy());
        await roverCard.locator('[data-rover-action="stop"]').click();
        await page.waitForFunction(() => !RoverWorkspaceUi.isInteractiveBusy());
        assert.match(await roverStatus.textContent(), /执行成功.*紧急停止/);
        finishDrive();
        await page.waitForTimeout(30);
        assert.doesNotMatch(await roverStatus.textContent(), /Late drive failure/);
        assert.equal(await roverStatus.evaluate(el => el.classList.contains('is-error')), false);
        slowDrive = false;
        await roverCard.locator('[data-rover-oled-input]').fill('Keep my draft');
        await roverCard.locator('[data-rover-mode="hold"]').click();
        const pad = await forward.boundingBox();
        await page.mouse.move(pad.x + pad.width / 2, pad.y + pad.height / 2);
        await page.mouse.down();
        await page.waitForFunction(() => document.querySelector('[data-rover-action="forward"]').hasPointerCapture(1));
        await forward.evaluate(el => { window.roverPadIdentity = el; });
        deviceList.find(d => d.deviceId === 'rover-01').diagnostics.hardwareHealth.batteryLevel = 52;
        await page.waitForFunction(() => document.querySelector('[data-rover-metric="battery"]')?.textContent.includes('52%'));
        assert.equal(await forward.evaluate(el => el === window.roverPadIdentity && el.hasPointerCapture(1)), true);
        assert.equal(await roverCard.locator('[data-rover-oled-input]').inputValue(), 'Keep my draft');
        await page.mouse.up();
        await page.waitForFunction(() => !RoverWorkspaceUi.isInteractiveBusy());
        assert.equal(roverPosted.at(-1).action, 'stop');
        if (process.env.GITHUB_SCREENSHOT_DIR) {
          await fs.mkdir(process.env.GITHUB_SCREENSHOT_DIR, { recursive: true });
          await page.screenshot({ path: path.join(process.env.GITHUB_SCREENSHOT_DIR, `rover-v2-${width}.png`) });
        }
        await page.keyboard.press('Escape');
        await modal.waitFor({ state: 'hidden' });
        if (width <= 768) {
          await page.locator('#menu-btn').click();
          await page.waitForFunction(() => document.querySelector('#sidebar')?.classList.contains('open'));
        }
        // Clicking a camera device row opens the dedicated Camera Workspace instead of jumping to chat
        await camRow.click();
        await modal.waitFor({ state: 'visible' });
        const camCard = popover.locator('[data-camera-workspace="cam-usb-01"]');
        await camCard.waitFor({ state: 'visible' });
        await camCard.getByText('书房 USB 摄像头', { exact: true }).waitFor();
        await camCard.locator('[data-cam-stage="cam-usb-01"]').waitFor({ state: 'visible' });
        await camCard.locator('[data-cam-capture="cam-usb-01"]').waitFor({ state: 'visible' });
        await camCard.locator('[data-cam-stream-toggle="cam-usb-01"]').waitFor({ state: 'visible' });
        await camCard.locator('[data-cam-resolution="cam-usb-01"]').waitFor({ state: 'visible' });
        await camCard.locator('[data-cam-interval="cam-usb-01"]').waitFor({ state: 'visible' });
        await camCard.locator('[data-cam-telemetry="cam-usb-01"]').waitFor({ state: 'visible' });
        assert.equal(await camCard.locator('[data-device-asr-select]').count(), 0);
        assert.equal(await camCard.locator('[data-device-tts-select]').count(), 0);
        assert.equal(await camCard.locator('[data-device-speed-preset-btn]').count(), 0);
        assert.equal(await camCard.getByRole('button', { name: '测试播报', exact: true }).count(), 0);
        assert.equal(await camCard.getByRole('button', { name: '在线升级', exact: true }).count(), 0);
        assert.equal(await camCard.locator('[data-device-asr-test-btn]').count(), 0);
        assert.equal(await camCard.locator('[data-device-telemetry-panel]').count(), 0);
        const camLayoutOk = await camCard.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const controlsOk = [...el.querySelectorAll('.cam-toolbar .device-action-btn, .cam-toolbar .device-select')].every((ctrl) => {
            const r = ctrl.getBoundingClientRect();
            return r.height >= 32 && r.left >= rect.left - 0.5 && r.right <= rect.right + 0.5;
          });
          return document.documentElement.scrollWidth <= window.innerWidth
            && rect.left >= 0 && rect.right <= window.innerWidth + 0.5
            && controlsOk;
        });
        assert.equal(camLayoutOk, true, `Camera workspace must fit without overflow at ${width}px`);

        // Opening the bound session from the Camera Workspace shows the top device bar
        await camCard.locator('[data-cam-open-session="chat"]').click();
        const sessionBar = page.locator('#device-session-bar');
        await sessionBar.waitFor({ state: 'visible' });
        assert.equal(await modal.isVisible(), false);
        await sessionBar.getByText('书房 USB 摄像头', { exact: true }).waitFor();
        await sessionBar.locator('[data-device-session-settings]').click();
        const drawer = sessionBar.locator('[data-device-session-drawer="cam-usb-01"]');
        await drawer.waitFor({ state: 'visible' });
        assert.equal(await drawer.locator('.device-card').count(), 1);
        assert.equal(await drawer.locator('[data-device-asr-select]').count(), 0);
        assert.equal(await drawer.locator('[data-device-tts-select]').count(), 0);
        assert.equal(await drawer.locator('[data-device-speed-preset-btn]').count(), 0);
        assert.equal(await drawer.getByRole('button', { name: '测试播报', exact: true }).count(), 0);
        assert.equal(await drawer.locator('[data-device-asr-test-btn]').count(), 0);
        assert.equal(await drawer.locator('[data-device-telemetry-panel]').count(), 0);
        const barLayoutOk = await sessionBar.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const controlsOk = [...el.querySelectorAll('.device-action-btn, .device-select')].every((ctrl) => {
            const r = ctrl.getBoundingClientRect();
            return r.height >= 32 && r.left >= rect.left - 0.5 && r.right <= rect.right + 0.5;
          });
          return document.documentElement.scrollWidth <= window.innerWidth
            && rect.left >= 0 && rect.right <= window.innerWidth + 0.5
            && el.scrollWidth <= el.clientWidth + 1
            && controlsOk;
        });
        assert.equal(barLayoutOk, true, `Native session device bar + drawer must fit without overflow at ${width}px`);

        await sessionBar.locator('.device-session-bar-head').getByRole('button', { name: '拍照', exact: true }).click();
        await sessionBar.getByText('已发送拍照指令', { exact: true }).waitFor();
        assert.deepEqual(postedCommands, [{ action: 'capture_photo', payload: { sessionId: 'chat', uploadToHub: true } }]);

        // Open full device settings view to verify camera onboarding prompt and deletion flow
        await page.evaluate(() => window.DeviceControlUi?.open?.({ kind: 'camera', deviceId: 'cam-usb-01' }));
        await modal.waitFor({ state: 'visible' });
        await popover.getByText('书房 USB 摄像头', { exact: true }).waitFor();
        await popover.getByText('已连摄像头', { exact: true }).waitFor();
        assert.equal(await popover.locator('.device-card').count(), 1);
        assert.equal(await popover.locator('[data-device-speed-preset-btn]').count(), 0);
        assert.equal(await popover.locator('[data-device-gateway-url]').count(), 0);
        assert.equal(await popover.locator('[data-copy-stackchan-prompt]').count(), 0);
        assert.equal(await popover.locator('[data-copy-camera-prompt]').count(), 1);
        await popover.locator('[data-device-session-select]').waitFor({ state: 'visible' });
        await popover.getByRole('button', { name: '绑定当前会话', exact: true }).waitFor({ state: 'visible' });

        let deletedDeviceUrl = '';
        await page.route('**/api/devices/cam-usb-01', (route) => {
          if (route.request().method() === 'DELETE') {
            deletedDeviceUrl = route.request().url();
            deviceList = deviceList.filter((d) => d.deviceId !== 'cam-usb-01');
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, deleted: true, deviceId: 'cam-usb-01' }) });
          }
          return route.continue();
        });
        const delBtn = popover.locator('[data-device-delete="cam-usb-01"]');
        assert.equal(await delBtn.textContent(), '删除');
        await delBtn.click();
        assert.equal(await delBtn.textContent(), '确认删除');
        await delBtn.click();
        await popover.getByText('已删除外设「书房 USB 摄像头」', { exact: true }).waitFor();
        assert.match(deletedDeviceUrl, /\/api\/devices\/cam-usb-01$/);
        assert.equal(await popover.locator('.device-card').count(), 0);

        await page.keyboard.press('Escape');
        await modal.waitFor({ state: 'hidden' });
        assert.deepEqual(f.errors, []);
        assert.deepEqual(f.browserErrors.console, []);
      } finally { await f.close(); }
    }
  });

  test('Clicking a bound StackChan device keeps sidebar focus in Devices without expanding or highlighting Compute (#1296)', async () => {
    for (const width of [360, 1280]) {
      const f = await fixture(width), { page } = f;
      try {
        await page.route('**/api/devices', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            devices: [{
              deviceId: 'stackchan-dell-7400',
              kind: 'stackchan',
              displayName: 'StackChan',
              online: true,
              hardwareConnected: true,
              version: '0.1.0',
              activeSession: { sessionId: 'chat', alias: 'StackChan' },
            }],
          }),
        }));
        await page.route('**/api/speech/capabilities', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, defaultProvider: 'auto', providers: { azure: { configured: false }, volcengine: { configured: false } } }),
        }));
        await page.route('**/api/sessions', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessions: [
              { sessionId: 'chat', hostId: 'host-0', workspaceId: 'repo', title: 'StackChan' },
              { sessionId: 'watch', hostId: 'host-1', title: 'Readonly chat' },
            ],
          }),
        }));
        await page.route('**/api/sessions/*/messages*', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ messages: [] }),
        }));

        // Start on a different session ('watch') with host-0's machine/agent/workspace collapsed under Compute
        await page.evaluate(async () => {
          const { state, selectSession, renderSessions } = window.uxFixture;
          await selectSession('watch', { expandTree: false });
          state.collapsedMachines.add('machine-0');
          state.collapsedAgents.add('host-0');
          state.workspaceExpandPref['host-0:repo'] = false;
          renderSessions();
        });
        await page.evaluate(() => window.DeviceControlUi.refresh());
        const openSidebarIfMobile = async () => {
          if (width <= 768 && !(await page.evaluate(() => document.querySelector('#sidebar')?.classList.contains('open')))) {
            await page.locator('#menu-btn').click();
            await page.waitForFunction(() => document.querySelector('#sidebar')?.classList.contains('open'));
          }
        };
        await openSidebarIfMobile();

        const devicesDisc = page.locator('[data-sidebar-disclosure="devices"]');
        if (await devicesDisc.getAttribute('aria-expanded') === 'false') await devicesDisc.click();
        const stackchanRow = page.locator('.devices-section .sidebar-device-row[data-device-id="stackchan-dell-7400"]');
        await stackchanRow.waitFor({ state: 'visible' });
        await stackchanRow.click();

        // Main pane opens the bound session with #device-session-bar
        await page.waitForFunction(() => window.uxFixture.state.activeSessionId === 'chat');
        await page.locator('#device-session-bar').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#device-workspace-view').isVisible(), false);

        // Compute tree remains collapsed and unhighlighted; Devices row owns the single aria-current mark
        await openSidebarIfMobile();
        const afterDeviceClick = await page.evaluate(() => ({
          machineCollapsed: window.uxFixture.state.collapsedMachines.has('machine-0'),
          agentCollapsed: window.uxFixture.state.collapsedAgents.has('host-0'),
          wsExpanded: Boolean(window.uxFixture.state.workspaceExpandPref['host-0:repo']),
          activeSidebarPath: window.uxFixture.state.activeSidebarPath,
          totalCurrent: document.querySelectorAll('.session-list [aria-current="true"]').length,
          deviceCurrent: document.querySelector('.devices-section .sidebar-device-row[data-device-id="stackchan-dell-7400"]')?.getAttribute('aria-current'),
          computeCurrent: document.querySelectorAll('.machines-section .tree-session-row.active, .machines-section [aria-current="true"]').length,
          computeCollapsedActive: document.querySelectorAll('.machines-section .has-collapsed-active').length,
        }));
        assert.equal(afterDeviceClick.machineCollapsed, true, `${width}px machine under Compute must stay collapsed`);
        assert.equal(afterDeviceClick.agentCollapsed, true, `${width}px host under Compute must stay collapsed`);
        assert.equal(afterDeviceClick.wsExpanded, false, `${width}px workspace under Compute must stay collapsed`);
        assert.deepEqual(afterDeviceClick.activeSidebarPath, { section: 'devices' });
        assert.equal(afterDeviceClick.totalCurrent, 1);
        assert.equal(afterDeviceClick.deviceCurrent, 'true');
        assert.equal(afterDeviceClick.computeCurrent, 0);
        assert.equal(afterDeviceClick.computeCollapsedActive, 0);

        // Even when Compute is manually expanded, Compute does not highlight the bound session while Devices owns focus
        await page.evaluate(() => {
          const { state, renderSessions } = window.uxFixture;
          state.collapsedMachines.delete('machine-0');
          state.collapsedAgents.delete('host-0');
          state.workspaceExpandPref['host-0:repo'] = true;
          renderSessions();
        });
        await page.locator('[data-sidebar-disclosure="machines"]').click();
        assert.equal(await page.locator('.machines-section .tree-session-row.active').count(), 0);
        assert.equal(await page.locator('.machines-section [aria-current="true"]').count(), 0);
        assert.equal(await page.locator('.devices-section.collapsed.has-collapsed-active .sidebar-active-dot').count(), 1);
        assert.equal(await page.locator('.session-list [aria-current="true"]').count(), 0);

        // Re-expanding Devices restores single aria-current on the bound device row
        await devicesDisc.click();
        assert.equal(await stackchanRow.getAttribute('aria-current'), 'true');
        assert.equal(await page.locator('.session-list [aria-current="true"]').count(), 1);

        // Collapsing the StackChan type group marks its type row with has-collapsed-active without leaking to Compute
        const stackchanTypeTrigger = page.locator('.devices-section [data-device-type-trigger="stackchan"]');
        await stackchanTypeTrigger.click();
        assert.equal(await page.locator('.devices-section .sidebar-device-type-group[data-device-type="stackchan"] .sidebar-device-type-row.has-collapsed-active').count(), 1);
        assert.equal(await page.locator('.machines-section .tree-session-row.active').count(), 0);
        await stackchanTypeTrigger.click();
        assert.equal(await stackchanRow.getAttribute('aria-current'), 'true');

        // Selecting the concrete session row under Compute transfers selection ownership cleanly to Compute
        await page.locator('[data-sidebar-disclosure="machines"]').click();
        const computeChatRow = page.locator('.machines-section .tree-session-row').filter({ hasText: 'UX probe chat' }).first();
        await computeChatRow.click();
        await openSidebarIfMobile();
        assert.equal(await page.locator('.machines-section .tree-session-row[aria-current="true"]').count(), 1);
        assert.equal(await page.locator('.devices-section [aria-current="true"]').count(), 0);
        assert.equal(await page.locator('.session-list [aria-current="true"]').count(), 1);
        assert.equal(await page.locator('#device-session-bar').isVisible(), true);

        // Clicking StackChan in Devices again while already on 'chat' reclaims focus in Devices
        await devicesDisc.click();
        await stackchanRow.click();
        await openSidebarIfMobile();
        assert.equal(await stackchanRow.getAttribute('aria-current'), 'true');
        assert.equal(await page.locator('.machines-section .tree-session-row.active').count(), 0);
        assert.equal(await page.locator('.session-list [aria-current="true"]').count(), 1);

        // Regression #1: expanded host with empty workspaceExpandPref must NOT auto-expand secondary workspace or Web chats
        await page.unroute('**/api/devices');
        await page.unroute('**/api/sessions');
        await page.route('**/api/devices', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            devices: [
              {
                deviceId: 'stackchan-loose',
                kind: 'stackchan',
                displayName: 'StackChan Loose',
                online: true,
                hardwareConnected: true,
                version: '0.1.0',
                activeSession: { sessionId: 'loose-chat', alias: 'StackChan' },
              },
              {
                deviceId: 'stackchan-room',
                kind: 'stackchan',
                displayName: 'StackChan Room',
                online: true,
                hardwareConnected: true,
                version: '0.1.0',
                activeSession: { sessionId: 'room-1', alias: 'Team Room' },
              },
              {
                deviceId: 'stackchan-unbound',
                kind: 'stackchan',
                displayName: 'StackChan Unbound',
                online: true,
                hardwareConnected: false,
                version: '0.1.0',
              },
            ],
          }),
        }));
        await page.route('**/api/sessions', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessions: [
              { sessionId: 'chat', hostId: 'host-0', workspaceId: 'repo', title: 'Recent Repo Chat', updatedAt: '2026-12-30T07:00:00.000Z' },
              { sessionId: 'loose-chat', hostId: 'host-0', title: 'StackChan', updatedAt: '2026-12-29T07:00:00.000Z' },
              { sessionId: 'room-1', kind: 'room', title: 'Team Room', participants: ['host-0'], updatedAt: '2026-12-29T06:00:00.000Z' },
              { sessionId: 'watch', hostId: 'host-1', title: 'Readonly chat', updatedAt: '2026-12-28T07:00:00.000Z' },
            ],
          }),
        }));
        await page.evaluate(async () => {
          const { state, selectSession, renderSessions } = window.uxFixture;
          state.sessions = [
            { sessionId: 'chat', hostId: 'host-0', workspaceId: 'repo', title: 'Recent Repo Chat', updatedAt: '2026-12-30T07:00:00.000Z' },
            { sessionId: 'loose-chat', hostId: 'host-0', title: 'StackChan', updatedAt: '2026-12-29T07:00:00.000Z' },
            { sessionId: 'room-1', kind: 'room', title: 'Team Room', participants: ['host-0'], updatedAt: '2026-12-29T06:00:00.000Z' },
            { sessionId: 'watch', hostId: 'host-1', title: 'Readonly chat', updatedAt: '2026-12-28T07:00:00.000Z' },
          ];
          state.collapsedMachines.clear();
          state.collapsedAgents.clear();
          state.workspaceExpandPref = {};
          await selectSession('watch', { expandTree: false });
          renderSessions();
        });
        await page.evaluate(() => window.DeviceControlUi.refresh());
        await openSidebarIfMobile();
        const machinesDisc = page.locator('[data-sidebar-disclosure="machines"]');
        if (await machinesDisc.getAttribute('aria-expanded') !== 'true') await machinesDisc.click();
        const looseToggle = page.locator('[data-sidebar-disclosure="workspace:host-0:__web_loose__"]');
        const repoToggle = page.locator('[data-sidebar-disclosure="workspace:host-0:repo"]');
        assert.equal(await repoToggle.getAttribute('aria-expanded'), 'true');
        assert.equal(await looseToggle.getAttribute('aria-expanded'), 'false');
        const expandDevices = async () => {
          const d = page.locator('[data-sidebar-disclosure="devices"]');
          if (await d.getAttribute('aria-expanded') === 'false') await d.click();
        };
        await expandDevices();
        await page.locator('.devices-section .sidebar-device-row[data-device-id="stackchan-loose"]').click();
        await page.waitForFunction(() => window.uxFixture.state.activeSessionId === 'loose-chat');
        await openSidebarIfMobile();
        assert.equal(await page.locator('.session-list [aria-current="true"]').count(), 1);
        await page.locator('[data-sidebar-disclosure="machines"]').click();
        assert.equal(await repoToggle.getAttribute('aria-expanded'), 'true', `${width}px default recent workspace must stay expanded`);
        assert.equal(await looseToggle.getAttribute('aria-expanded'), 'false', `${width}px Web chats must NOT auto-expand`);
        assert.equal(await page.locator('.machines-section .has-collapsed-active').count(), 0);

        // Regression #3: topbar locate button on a room-bound device transfers focus to expanded Rooms section
        await expandDevices();
        await page.locator('.devices-section .sidebar-device-row[data-device-id="stackchan-room"]').click();
        await page.waitForFunction(() => window.uxFixture.state.activeSessionId === 'room-1');
        await openSidebarIfMobile();
        assert.equal(await page.locator('.devices-section .sidebar-device-row[data-device-id="stackchan-room"]').getAttribute('aria-current'), 'true');
        assert.equal(await page.locator('.room-section [aria-current="true"]').count(), 0);
        if (width <= 768) {
          await page.locator('#sidebar-close-btn').click();
          await page.waitForFunction(() => !document.querySelector('#sidebar')?.classList.contains('open'));
        }
        await page.locator('#locate-session-btn').click();
        assert.equal(await page.locator('.devices-section [aria-current="true"]').count(), 0);
        assert.equal(await page.locator('.room-section [aria-current="true"]').count(), 1);
        assert.equal(await page.locator('.session-list [aria-current="true"]').count(), 1);

        // Regression #2 & #4: opening unbound device while Game Room is active keeps single aria-current, and clicking '全部' clears device filter highlight
        await page.evaluate(() => {
          const { state, renderSessions } = window.uxFixture;
          state.gameRoom.active = true;
          state.gameRoom.view = 'lobby';
          state.gameRoom.activeGameType = 'undercover';
          renderSessions();
        });
        await page.locator('[data-sidebar-disclosure="games"]').click();
        assert.equal(await page.locator('.game-entity-main[aria-current="true"]').count(), 1);
        await expandDevices();
        await page.locator('.devices-section .sidebar-device-row[data-device-id="stackchan-unbound"]').click();
        await page.locator('#device-workspace-view').waitFor({ state: 'visible' });
        await openSidebarIfMobile();
        assert.equal(await page.locator('.game-entity-main[aria-current="true"]').count(), 0);
        assert.equal(await page.locator('.devices-section .sidebar-device-row[data-device-id="stackchan-unbound"]').getAttribute('aria-current'), 'true');
        assert.equal(await page.locator('.session-list [aria-current="true"]').count(), 1);
        if (width <= 768) {
          await page.locator('#sidebar-close-btn').click();
          await page.waitForFunction(() => !document.querySelector('#sidebar')?.classList.contains('open'));
        }
        await page.locator('#device-control-popover').getByRole('button', { name: '全部', exact: true }).click();
        await openSidebarIfMobile();
        assert.equal(await page.locator('.devices-section [aria-current="true"]').count(), 0);
        assert.equal(await page.locator('.session-list [aria-current="true"]').count(), 0);

        // Regression #2b: Project Lead coordinator session does not share aria-current when Devices workspace is open
        await page.route('**/api/projects', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            projects: [{
              projectId: 'proj-1',
              name: 'Demo Project',
              primaryRepo: 'example-org/demo',
              coordinatorSessionId: 'proj-coord-1',
            }],
          }),
        }));
        await page.evaluate(async () => {
          const { state, selectSession, renderSessions } = window.uxFixture;
          state.member = { memberId: 'owner', role: 'owner' };
          state.gameRoom.active = false;
          state.sessions.push({
            sessionId: 'proj-coord-1',
            hostId: 'host-0',
            sessionRole: 'project_coordinator',
            projectId: 'proj-1',
            title: 'Demo Project',
            updatedAt: '2026-12-30T07:05:00.000Z',
          });
          await selectSession('proj-coord-1', { expandTree: false });
          renderSessions();
        });
        await openSidebarIfMobile();
        await page.locator('.project-section .project-list-item[aria-current="true"]').waitFor({ state: 'visible' });
        await expandDevices();
        await page.locator('.devices-section .sidebar-device-row[data-device-id="stackchan-unbound"]').click();
        await page.locator('#device-workspace-view').waitFor({ state: 'visible' });
        await openSidebarIfMobile();
        assert.equal(await page.locator('.project-section [aria-current="true"]').count(), 0);
        assert.equal(await page.locator('.devices-section .sidebar-device-row[data-device-id="stackchan-unbound"]').getAttribute('aria-current'), 'true');
        assert.equal(await page.locator('.session-list [aria-current="true"]').count(), 1);

        assert.deepEqual(f.errors, []);
        assert.deepEqual(f.browserErrors.console, []);
      } finally { await f.close(); }
    }
  });

  test('Capability Vault UI renders masked Owner keys, capability checks, and 422 validation errors without overflow at 360px and 1280px', async () => {
    for (const width of [360, 1280]) {
      const f = await fixture(width), { page } = f;
      try {
        let savedPutBody = null;
        let testedVolcBody = null;
        let savedVolcPutBody = null;
        let failVolcSave = true;
        const requireForCatalog = createRequire(import.meta.url);
        const { getCapabilityVaultCatalog } = requireForCatalog('../../api/src/lib/capabilityRegistry.js');
        await page.route('**/api/capabilities/keys', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            vaultReady: true,
            catalog: getCapabilityVaultCatalog(),
            keys: [
              {
                keyId: 'azure_speech',
                label: 'Azure Speech (TTS / STT)',
                builtIn: true,
                configured: true,
                source: 'vault',
                hasVaultOverride: true,
                fields: { key: 'sk-****9f2a', region: 'eastasia', defaultVoice: 'zh-CN-XiaoxiaoNeural', defaultLanguage: 'zh-CN' },
                secretFields: ['key'],
                verified: {
                  ok: true,
                  checkedAt: '2026-12-28T10:00:00.000Z',
                  capabilities: { realtimeAsr: true, stt: true, tts: true },
                  checks: { sts: { ok: true, status: 200, region: 'eastasia', message: 'STS 鉴权通过' } },
                },
              },
              {
                keyId: 'volcengine_speech',
                label: '火山豆包语音 (TTS / ASR)',
                builtIn: true,
                configured: true,
                source: 'vault',
                hasVaultOverride: true,
                fields: { apiKey: 'ak-****8899', defaultVoice: 'zh_female_cancan_mars_bigtts', realtimeModel: 'seed-asr-realtime-2.0', asrResourceId: 'legacy.ignored', realtimeEndpoint: '' },
                secretFields: ['apiKey'],
                verified: {
                  ok: true,
                  checkedAt: '2026-12-28T10:00:00.000Z',
                  capabilities: { realtimeAsr: true, tts: false },
                  checks: {
                    realtimeAsr: { ok: true, status: 101, model: 'seed-asr-realtime-2.0', message: '实时 ASR 连接通过' },
                    tts: { ok: false, code: '45000030', status: 403, voice: 'zh_female_cancan_mars_bigtts', message: 'resource not granted' },
                  },
                },
              },
              {
                keyId: 'deepseek',
                label: 'DeepSeek API',
                builtIn: true,
                configured: false,
                source: 'none',
                hasVaultOverride: false,
                fields: { apiKey: '', baseUrl: '' },
                secretFields: ['apiKey'],
                verified: null,
              },
            ],
          }),
        }));
        await page.route('**/api/hosts', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            hosts: [
              { hostId: 'dell-7400', displayName: 'Dell 7400', online: true },
              { hostId: 'home-copilot', displayName: 'Home Copilot', online: false },
            ],
          }),
        }));
        await page.route('**/api/capabilities/keys/volcengine_speech/test', (route) => {
          testedVolcBody = route.request().postDataJSON();
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              keyId: 'volcengine_speech',
              verified: {
                ok: true,
                checkedAt: '2026-12-28T10:05:00.000Z',
                capabilities: { realtimeAsr: true, tts: false },
                checks: {
                  realtimeAsr: { ok: true, status: 101, model: 'seed-asr-realtime-2.0', message: '实时 ASR 连接通过' },
                  tts: { ok: false, code: '45000030', status: 403, voice: 'zh_female_cancan_mars_bigtts', message: 'resource not granted' },
                },
              },
            }),
          });
        });
        await page.route('**/api/capabilities/keys/volcengine_speech', (route) => {
          savedVolcPutBody = route.request().postDataJSON();
          if (failVolcSave) {
            failVolcSave = false;
            return route.fulfill({
              status: 422,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                code: 'CREDENTIAL_VALIDATION_FAILED',
                error: '火山豆包语音密钥校验未通过',
                checks: {
                  realtimeAsr: { ok: false, code: '401', status: 401, message: 'invalid api key' },
                  tts: { ok: false, code: '45000030', status: 403, message: 'resource not granted' },
                },
              }),
            });
          }
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, key: { keyId: 'volcengine_speech', configured: true } }),
          });
        });

        await page.route('**/api/capabilities/keys/deepseek', (route) => {
          savedPutBody = route.request().postDataJSON();
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, key: { keyId: 'deepseek', configured: true } }),
          });
        });

        let azureDeviceUri = 'https://login.microsoft.com/device';
        await page.route('**/api/capabilities/azure-speech/device-code', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            flowId: 'azsp_0123456789abcdef01234567',
            userCode: 'AZSP-9012',
            verificationUri: azureDeviceUri,
            expiresIn: 900,
            interval: 3,
          }),
        }));
        await page.route('**/api/capabilities/azure-speech/poll', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, status: 'pending', interval: 3 }),
        }));

        await page.evaluate(() => document.getElementById('devices-btn').click());
        await page.locator('#tab-btn-auth').click();
        await page.evaluate(() => window.CapabilityVaultUi.refresh());

        const vaultTab = page.locator('#auth-subtab-vault');
        await vaultTab.waitFor({ state: 'visible' });
        const panel = page.locator('#capability-vault-panel');
        // Vault is an isolated sub-tab, hidden while Copilot/Azure sub-tab is active
        await panel.waitFor({ state: 'hidden' });
        await vaultTab.click();
        await panel.waitFor({ state: 'visible' });
        await page.locator('#auth-pane-copilot').waitFor({ state: 'hidden' });
        await page.locator('#auth-pane-azure').waitFor({ state: 'hidden' });
        await panel.getByText('sk-****9f2a', { exact: false }).waitFor();
        const azureCard = panel.locator('.cv-card[data-key-id="azure_speech"]');
        await azureCard.getByText('已验证入库', { exact: true }).waitFor();
        await azureCard.locator('[data-cv-cap="sts"]').getByText('STS / ASR / TTS ✓', { exact: true }).waitFor();
        await azureCard.locator('[data-cv-test-btn]').waitFor({ state: 'visible' });
        await azureCard.locator('[data-cv-azure-import]').waitFor({ state: 'visible' });
        await azureCard.locator('[data-cv-azure-import]').click();
        await azureCard.locator('.cv-device-code').getByText('AZSP-9012', { exact: true }).waitFor();
        const azureLoginLink = azureCard.getByRole('link', { name: '前往 Azure 登录 ↗', exact: true });
        await azureLoginLink.waitFor();
        assert.equal(await azureLoginLink.getAttribute('href'), 'https://login.microsoft.com/device');
        await azureCard.getByRole('button', { name: '取消', exact: true }).click();

        // Untrusted path/query on login.microsoft.com must not render a login link
        azureDeviceUri = 'https://login.microsoft.com/device?code=SECRET';
        await azureCard.locator('[data-cv-azure-import]').click();
        await azureCard.locator('.cv-device-code').getByText('AZSP-9012', { exact: true }).waitFor();
        assert.equal(await azureCard.getByRole('link', { name: '前往 Azure 登录 ↗', exact: true }).count(), 0);
        await azureCard.getByRole('button', { name: '取消', exact: true }).click();
        azureDeviceUri = 'https://login.microsoft.com/device';

        const volcCard = panel.locator('.cv-card[data-key-id="volcengine_speech"]');
        await volcCard.getByText('已验证入库', { exact: true }).waitFor();
        assert.equal(await volcCard.locator('[data-field-name="asrResourceId"]').count(), 0, 'Deprecated Flash ASR asrResourceId field must not be rendered');
        assert.equal(await volcCard.locator('details[data-cv-advanced-fold]').evaluate((el) => el.open), false);
        assert.equal(await volcCard.locator('[data-field-name="realtimeEndpoint"]').count(), 1);
        assert.equal(await volcCard.locator('input[data-cv-allow-worker]').count(), 0);
        await volcCard.locator('[data-cv-cap="realtimeAsr"].cv-cap-ok').getByText('实时 ASR ✓ seed-asr-realtime-2.0', { exact: true }).waitFor();
        await volcCard.locator('[data-cv-cap="tts"].cv-cap-fail').getByText('语音合成 TTS ✗ 45000030', { exact: true }).waitFor();
        await volcCard.locator('.cv-cap-detail').getByText('resource not granted', { exact: false }).waitFor();

        // Test connectivity button hits POST /test with empty body for saved key without saving
        await volcCard.locator('[data-cv-test-btn]').click();
        await volcCard.locator('.cv-check-list').getByText('实时 ASR：✓ 实时 ASR 连接通过', { exact: false }).waitFor();
        await volcCard.locator('.cv-check-list').getByText('语音合成 TTS：✗ resource not granted [45000030]', { exact: false }).waitFor();
        assert.deepEqual(testedVolcBody, {});

        // Editing an input and clicking Test Connectivity sends the unsaved fields to POST /test
        await volcCard.locator('input[data-field-name="apiKey"]').fill('unsaved-probe-key');
        await volcCard.locator('[data-cv-test-btn]').click();
        await volcCard.locator('.cv-check-list').getByText('实时 ASR：✓ 实时 ASR 连接通过', { exact: false }).waitFor();
        assert.equal(testedVolcBody?.fields?.apiKey, 'unsaved-probe-key');

        // 422 save-time validation failure shows structured checks and preserved-key reassurance
        await volcCard.locator('input[data-field-name="apiKey"]').fill('bad-volc-key');
        await volcCard.getByRole('button', { name: '校验并保存', exact: true }).click();
        await volcCard.locator('.cv-feedback.is-error').getByText('火山豆包语音密钥校验未通过', { exact: true }).waitFor();
        await volcCard.locator('.cv-feedback.is-error .cv-check-list').getByText('实时 ASR：✗ invalid api key [401]', { exact: false }).waitFor();
        await volcCard.locator('.cv-feedback.is-error').getByText('原有密钥未被覆盖', { exact: true }).waitFor();

        // Valid save succeeds and persists 3.0 voice fields (while previously saved legacy 1.0 value rendered as custom option)
        const voiceSelectOpts = await volcCard.locator('select[data-field-name="defaultVoice"]').evaluate((el) => [...el.options].map((o) => ({ value: o.value, text: o.textContent })));
        assert.ok(voiceSelectOpts.some((o) => o.value === 'multi_female_tuanzi_v3_uranus_bigtts'), 'Volcengine 3.0 voice options must be rendered');
        assert.ok(voiceSelectOpts.some((o) => o.value === 'zh_female_cancan_mars_bigtts' && o.text.includes('当前自定义')), 'Legacy saved voice renders gracefully as custom option');
        await volcCard.locator('input[data-field-name="apiKey"]').fill('volc-single-key-999');
        await volcCard.locator('select[data-field-name="defaultVoice"]').selectOption('multi_male_taocheng_v3_uranus_bigtts');
        await volcCard.locator('select[data-field-name="realtimeModel"]').selectOption('seed-asr-realtime-2.5-261225');
        await volcCard.getByRole('button', { name: '校验并保存', exact: true }).click();
        await volcCard.getByText('已验证连通性并加密保存', { exact: true }).waitFor();
        assert.deepEqual(savedVolcPutBody, {
          fields: {
            apiKey: 'volc-single-key-999',
            defaultVoice: 'multi_male_taocheng_v3_uranus_bigtts',
            realtimeModel: 'seed-asr-realtime-2.5-261225',
          },
        });

        const deepseekCard = panel.locator('.cv-card[data-key-id="deepseek"]');
        await deepseekCard.getByText('未配置', { exact: true }).waitFor();
        assert.equal(await deepseekCard.locator('input[data-cv-allow-worker]').count(), 0);

        // Every Vault form and secret input must carry unique card-scoped names & autofill guards (Issue #1156)
        const inputIsolation = await panel.evaluate((el) => {
          const forms = [...el.querySelectorAll('form.cv-form')];
          const controls = [...el.querySelectorAll('form.cv-form input, form.cv-form select')];
          const names = controls.map((c) => c.getAttribute('name') || '');
          const pwds = [...el.querySelectorAll('form.cv-form input[type="password"]')];
          return {
            allFormsAutocompleteOff: forms.length === 3 && forms.every((f) => f.getAttribute('autocomplete') === 'off'),
            allNamed: names.length > 0 && names.every(Boolean),
            allNamesUnique: new Set(names).size === names.length,
            azureKeyName: el.querySelector('.cv-card[data-key-id="azure_speech"] input[data-field-name="key"]')?.getAttribute('name') || '',
            volcKeyName: el.querySelector('.cv-card[data-key-id="volcengine_speech"] input[data-field-name="apiKey"]')?.getAttribute('name') || '',
            deepseekKeyName: el.querySelector('.cv-card[data-key-id="deepseek"] input[data-field-name="apiKey"]')?.getAttribute('name') || '',
            pwdGuardsOk: pwds.length === 3 && pwds.every((p) => (
              p.getAttribute('autocomplete') === 'new-password'
              && p.getAttribute('data-1p-ignore') === 'true'
              && p.getAttribute('data-lpignore') === 'true'
              && p.getAttribute('data-bwignore') === 'true'
              && p.spellcheck === false
            )),
          };
        });
        assert.deepEqual(inputIsolation, {
          allFormsAutocompleteOff: true,
          allNamed: true,
          allNamesUnique: true,
          azureKeyName: 'cv-azure_speech--key',
          volcKeyName: 'cv-volcengine_speech--apiKey',
          deepseekKeyName: 'cv-deepseek--apiKey',
          pwdGuardsOk: true,
        });

        await deepseekCard.locator('input[data-field-name="apiKey"]').fill('sk-deepseek-test-1234');
        await deepseekCard.getByRole('button', { name: '保存', exact: true }).click();
        await deepseekCard.getByText('已加密保存并即时生效', { exact: true }).waitFor();

        assert.deepEqual(savedPutBody, {
          fields: { apiKey: 'sk-deepseek-test-1234' },
        });

        const layoutOk = await panel.evaluate((el) => {
          const modalCard = document.querySelector('#admin-modal .modal-card');
          return document.documentElement.scrollWidth <= window.innerWidth
            && el.scrollWidth <= el.clientWidth + 1
            && (!modalCard || modalCard.scrollWidth <= modalCard.clientWidth + 1);
        });
        assert.equal(layoutOk, true, `Capability Vault UI must fit without overflow at ${width}px`);
        assert.deepEqual(f.errors, []);
        assert.deepEqual(
          f.browserErrors.console.filter((msg) => !msg.includes('status of 422')),
          [],
        );
      } finally { await f.close(); }
    }
  });
});
