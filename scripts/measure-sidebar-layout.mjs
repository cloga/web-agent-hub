import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

// Native Chromium/CDP keeps the rendered-layout gate dependency-free.
// Contract: https://learn.microsoft.com/microsoft-edge/devtools/protocol/
export async function measureSidebarLayout({ html, css, appJs, queueJs, azureJs, inboxJs, artifactDir, verifyPage, verifyQueuePage, verifyAzurePage, verifyInboxPage, verifyExperiencePage, verifyHandoverPage, verifyDispatchOwnershipPage }) {
  const browserPath = [
    process.env.BROWSER_PATH,
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((candidate) => candidate && fs.existsSync(candidate));
  assert.ok(browserPath, 'Sidebar layout gate requires Chromium/Edge (or BROWSER_PATH).');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-sidebar-'));
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url.startsWith('/styles.css')) {
      res.setHeader('Content-Type', 'text/css');
      res.end(css);
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, ''));
    }
  });
  let browser;
  let socket;
  let send;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // Headless hosts may have no mouse. Start with Blink's hover (2) and fine pointer (4);
    // CDP touch emulation overrides these defaults for the mobile cases below.
    browser = spawn(browserPath, [
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
      '--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' });
    let launchError;
    browser.on('error', (error) => { launchError = error; });
    const portFile = path.join(profile, 'DevToolsActivePort');
    let port = '';
    for (let i = 0; !port; i++) {
      if (launchError) throw launchError;
      assert.ok(i < 200 && browser.exitCode === null, 'Isolated browser did not become ready.');
      try {
        const candidate = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
        if (/^\d+$/.test(candidate)) port = candidate;
      } catch (error) {
        if (!['ENOENT', 'EBUSY'].includes(error.code)) throw error;
      }
      if (!port) await delay(100);
    }
    const endpoint = `http://127.0.0.1:${port}`;
    const [targets, protocol] = await Promise.all([
      fetch(`${endpoint}/json/list`).then((res) => res.json()),
      fetch(`${endpoint}/json/protocol`).then((res) => res.json()),
    ]);
    socket = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    let sequence = 0;
    const pending = new Map();
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (pending.has(message.id)) {
        const { resolve, reject, timer } = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(timer);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      }
    });
    send = (method, params = {}) => {
      const [domain, name] = method.split('.');
      const command = protocol.domains.find((entry) => entry.domain === domain)?.commands.find((entry) => entry.name === name);
      assert.ok(command, `CDP method ${method} must exist in the running browser schema.`);
      for (const key of Object.keys(params)) {
        assert.ok(command.parameters?.some((param) => param.name === key), `Unknown ${method} parameter ${key}`);
      }
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }, 15000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    };
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    await send('Page.enable');
    await send('DOM.enable');
    await send('CSS.enable');
    const url = `http://127.0.0.1:${server.address().port}/`;
    await send('Page.navigate', { url });
    for (let i = 0; !(await evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === "complete"`)); i++) {
      assert.ok(i < 100, 'Layout fixture did not load.');
      await delay(50);
    }
    const boot = 'bootstrap().catch((err) => showBootError(err && err.message));';
    assert.ok(appJs.includes(boot), 'Fixture must replace the real bootstrap, never authenticate or call remote APIs.');
    await evaluate(queueJs);
    if (azureJs) await evaluate(azureJs);
    if (inboxJs) await evaluate(inboxJs);
    await evaluate(appJs.replaceAll(boot, `window.layoutFixture = {
      state, renderSessions, renderHosts, hostTooltip, hostActivityLabel, findActiveSessionLocation, syncComposerActionButtons, renderApproval, renderReadonlyWatchBanner,
      renderMessages, handleHubEvent, upsertSessionStream, loadMessages, loadEarlierMessages, boundMessageWindow,
      updateLiveSingleStreamRowInPlace, updateLiveRoomStreamRowInPlace,
      renderHostUpdateBanner,
      renderQueueBanner, renderStreamingControls,
      serverQueue, queueRequest, beginQueueEdit, finishQueueEdit, enqueueComposerDraft,
      smPanelState, renderSuperMasterLedgerList, renderSuperMasterTopbarBadges,
      rolloverSuperMasterSession, openSuperMasterPolicyModal, dispatchTurn, saveDraft, restoreDraft,
      setSuperMasterTestHooks(hooks) {
        const original = { api, selectSession, showTurnRailPreview };
        api = hooks.api; selectSession = hooks.selectSession; showTurnRailPreview = hooks.showTurnRailPreview;
        return () => { api = original.api; selectSession = original.selectSession; showTurnRailPreview = original.showTurnRailPreview; };
      },
      setQueueTestDispatch(callback) {
        const original = dispatchTurn;
        dispatchTurn = callback;
        return () => { dispatchTurn = original; };
      },
      get liveTurnTimerInterval() { return liveTurnTimerInterval; },
    };`));
    await evaluate(`(() => {
      const { state, renderSessions } = layoutFixture;
      const fixtureStyle = document.createElement('style');
      fixtureStyle.textContent = '.sidebar { transition: none; }';
      document.head.appendChild(fixtureStyle);
      const updatedAt = new Date(Date.now() - 13 * 60000).toISOString();
      const title = '[派单] 收紧侧边栏多级嵌套缩进并优化 Session 悬浮操作不挤标题';
      state.hosts = ['dsh', 'copilot-cli'].map((adapterType, i) => ({
        hostId: 'host-' + i, displayName: i ? ' HOST-1 ' : '完整 Agent 标题 ' + adapterType,
        adapterType, machine: 'machine-' + i, online: true, activeTurnsCount: 1,
        workspaceTree: [{ workspaceId: 'repo', title: '完整仓库名称 web-agent-hub',
          path: 'repo', sessions: [
            { sessionId: 'native-' + i, title, updatedAt },
            { sessionId: 'unlinked-' + i, title, updatedAt, busy: true },
          ] }],
      }));
      state.hosts.push({ hostId: 'offline', displayName: 42, online: false });
      state.sessions = state.hosts.slice(0, 2).flatMap((host) => [
        { sessionId: host.hostId + '-web', hostId: host.hostId, workspaceId: 'repo', title, updatedAt },
        { sessionId: host.hostId + '-linked', hostId: host.hostId, dshSessionId: 'native-' + host.hostId.slice(-1), title, updatedAt },
        { sessionId: host.hostId + '-loose', hostId: host.hostId, title, updatedAt },
      ]);
      state.sessions.push({ sessionId: 'room', kind: 'room', title: '完整群聊名称 Group Chat', participants: [], updatedAt });
      state.selectedHostId = 'host-0';
      state.workspaceExpandPref = Object.fromEntries(state.hosts.slice(0, 2).flatMap((host) => [
        [host.hostId + ':repo', true], [host.hostId + ':__web_loose__', true],
      ]));
      renderSessions();
      document.getElementById('boot-view').classList.add('hidden');
      document.getElementById('app-view').classList.remove('hidden');
      document.querySelector('.sidebar').classList.add('open');
    })()`);
    const results = [];
    let touchEnabled = false;
    for (const [viewport, sidebar, touch] of [[1280, 260, false], [1280, 280, false], [1280, 288, false], [360, 280, true], [390, 280, true]]) {
      await send('Emulation.setDeviceMetricsOverride', { width: viewport, height: 900, deviceScaleFactor: 1, mobile: touch });
      // Sending disabled before touch starts restores the host's pointer settings.
      if (touch !== touchEnabled) {
        await send('Emulation.setTouchEmulationEnabled', { enabled: touch });
        touchEnabled = touch;
      }
      const inputMode = touch ? '(hover: none) and (pointer: coarse)' : '(hover: hover) and (pointer: fine)';
      assert.ok(await evaluate(`matchMedia(${JSON.stringify(inputMode)}).matches`),
        `${viewport}px layout fixture requires ${inputMode}.`);
      await evaluate(`document.documentElement.style.setProperty('--sidebar-width', '${sidebar}px')`);
      // Exercise the real drawer width on phones, not a smaller synthetic sidebar.
      const metrics = await evaluate(`(() => {
        const q = (selector) => document.querySelector(selector);
        const { state, hostActivityLabel } = layoutFixture;
        for (const host of state.hosts) {
          const name = [...document.querySelectorAll('.agent-name')].find((el) => el.textContent === String(host.displayName));
          const row = name.closest('.agent-header');
          const toggle = row.querySelector('button.agent-toggle');
          const add = row.querySelector('.tree-action-btn');
          const hints = [name.title, row.title, ...(toggle ? [toggle.title, row.querySelector('.agent-status-badge').title] : []),
            ...(add ? [add.title, add.getAttribute('aria-label')] : [])];
          if (hints.some((hint) => hint.toLowerCase().split(host.hostId).length !== 2)) {
            throw new Error('Sidebar tooltips must identify ' + host.hostId + ' exactly once');
          }
          const secondary = [...name.parentElement.children].slice(1);
          if (host.online ? secondary.length !== 1 || secondary[0].textContent !== hostActivityLabel(host) : secondary.length) {
            throw new Error('Host tooltips must not change the activity row or add an offline row');
          }
        }
        const rows = [...document.querySelectorAll('.workspace-sessions .tree-session-row')];
        const title = rows[0].querySelector('.tree-session-title');
        const icon = q('.sidebar-section-icon').getBoundingClientRect();
        const guide = q('.game-entity-list').getBoundingClientRect();
        const topIcons = [...document.querySelectorAll('.sm-entry-icon, .sidebar-section-icon')].map((el) => el.getBoundingClientRect().x);
        const topLabels = [...document.querySelectorAll('.sm-entry-label, .sidebar-section-title')].map((el) => el.getBoundingClientRect().x);
        return {
          viewport: innerWidth, sidebar: q('.sidebar').getBoundingClientRect().width, touch: ${touch},
          widths: rows.map((row) => row.querySelector('.tree-session-title').getBoundingClientRect().width),
          titleX: title.getBoundingClientRect().x,
          topIcons, topLabels, guideAxisError: Math.abs(guide.x + 0.5 - icon.x - icon.width / 2),
          allGuidesCentered: [...document.querySelectorAll('.game-entity-list, .room-list, .machine-list')].every((list) => {
            const parentIcon = list.parentElement.querySelector('.sidebar-section-icon').getBoundingClientRect();
            return Math.abs(list.getBoundingClientRect().x + 0.5 - parentIcon.x - parentIcon.width / 2) < 0.1;
          }),
          sidebarVisible: Math.abs(q('.sidebar').getBoundingClientRect().x) < 0.1,
          trailingDisclosures: [...document.querySelectorAll('.agent-toggle, .workspace-toggle')].every((toggle) => {
            const chevron = toggle.querySelector('.tree-chevron');
            return !chevron || chevron === toggle.lastElementChild;
          }),
          overflow: [...document.querySelectorAll('.session-list, .machine-list, .machine-children, .agent-children, .workspace-sessions, .tree-session-item, .tree-session-row')]
            .some((el) => el.scrollWidth > el.clientWidth + 1),
          tooltips: [...document.querySelectorAll('.agent-name, .workspace-title, .tree-session-row')]
            .every((el) => (el.title || '').includes((el.querySelector('.tree-session-title')?.textContent || el.textContent).trim())),
          actionTargets: [...document.querySelectorAll('.tree-session-item button:not(.tree-session-row)')]
            .map((el) => ({ width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height })),
          idleActions: q('.tree-session-actions') ? getComputedStyle(q('.tree-session-actions')).opacity : null,
        };
      })()`);
      const { root } = await send('DOM.getDocument');
      const { nodeIds } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '.tree-session-item' });
      metrics.interactions = [];
      for (let index = 0; index < nodeIds.length; index++) {
        const measureInteraction = () => evaluate(`(() => {
          const item = document.querySelectorAll('.tree-session-item')[${index}];
          const title = item.querySelector('.tree-session-title').getBoundingClientRect();
          const actions = item.querySelector('.tree-session-actions');
          return {
            width: title.width,
            actions: actions ? getComputedStyle(actions).opacity : null,
            metadata: item.querySelector('.tree-session-meta') ? getComputedStyle(item.querySelector('.tree-session-meta')).visibility : null,
            clearOfTitle: actions ? actions.getBoundingClientRect().left - parseFloat(getComputedStyle(actions, '::before').width) >= title.right - 0.1 : false,
          };
        })()`);
        const idle = await measureInteraction();
        await send('CSS.forcePseudoState', { nodeId: nodeIds[index], forcedPseudoClasses: ['hover'] });
        const hover = await measureInteraction();
        await send('CSS.forcePseudoState', { nodeId: nodeIds[index], forcedPseudoClasses: [] });
        await evaluate(`document.querySelectorAll('.tree-session-item')[${index}].querySelector('.room-edit-btn').focus()`);
        const focus = await measureInteraction();
        await evaluate('document.activeElement.blur()');
        metrics.interactions.push({ idle, hover, focus });
      }
      const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '.workspace-sessions .tree-session-item' });
      await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
      metrics.hoverWidth = await evaluate(`document.querySelector('.workspace-sessions .tree-session-title').getBoundingClientRect().width`);
      metrics.hoverActions = await evaluate(`(() => { const el = document.querySelector('.workspace-sessions .tree-session-actions'); return el ? getComputedStyle(el).opacity : null; })()`);
      await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
      await evaluate(`document.querySelector('.workspace-sessions .room-edit-btn').focus()`);
      metrics.focusWidth = await evaluate(`document.querySelector('.workspace-sessions .tree-session-title').getBoundingClientRect().width`);
      metrics.focusActions = await evaluate(`(() => { const el = document.querySelector('.workspace-sessions .tree-session-actions'); return el ? getComputedStyle(el).opacity : null; })()`);
      await evaluate('document.activeElement.blur()');
      await evaluate(`document.querySelector('.session-list').scrollTop = 0`);
      if (artifactDir) {
        fs.mkdirSync(artifactDir, { recursive: true });
        const screenshot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(artifactDir, `sidebar-${viewport}-${sidebar}.png`), Buffer.from(screenshot.data, 'base64'));
      }
      metrics.chatStates = [];
      await evaluate(`document.querySelector('.sidebar').classList.remove('open')`);
      for (const mode of ['idle', 'streaming', 'readonly', 'approval']) {
        const chatState = await evaluate(`(() => {
          const { state, syncComposerActionButtons, renderApproval, renderReadonlyWatchBanner } = layoutFixture;
          const mode = ${JSON.stringify(mode)};
          state.activeSessionId = mode === 'readonly' ? 'host-1-linked' : 'host-0-web';
          state.streamingTurnId = mode === 'streaming' ? 'fixture-turn' : null;
          state.pendingApproval = mode === 'approval' ? { title: '操作确认', summary: '确认执行本地测试命令' } : null;
          document.getElementById('prompt-input').value = mode === 'streaming' ? '下一步继续' : '';
          const model = document.getElementById('model-select');
          model.classList.remove('hidden');
          if (!model.options.length) model.add(new Option('Test model', 'fixture'));
          syncComposerActionButtons();
          renderReadonlyWatchBanner();
          renderApproval();
          const visible = (el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
          const controls = [...document.querySelectorAll('.composer-toolbar button, .composer-toolbar select, .readonly-watch-banner button, .approval-banner button')].filter(visible);
          const rectangles = controls.map((el) => el.getBoundingClientRect());
          const overlap = rectangles.some((a, i) => rectangles.slice(i + 1).some((b) =>
            a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1));
          const textarea = document.getElementById('prompt-input').getBoundingClientRect();
          const toolbar = document.querySelector('.composer-toolbar').getBoundingClientRect();
          return {
            mode, overlap,
            overflow: document.documentElement.scrollWidth > innerWidth
              || [...document.querySelectorAll('.topbar, .composer-toolbar, .readonly-watch-banner, .approval-banner')].some((el) => el.scrollWidth > el.clientWidth + 1),
            textareaAbove: !textarea.width || textarea.bottom <= toolbar.top + 1,
            textareaFont: getComputedStyle(document.getElementById('prompt-input')).fontSize,
            steerVisible: visible(document.getElementById('steer-btn')),
            stopVisible: visible(document.getElementById('stop-btn')),
            watchVisible: visible(document.getElementById('readonly-watch-banner')),
            approvalVisible: visible(document.getElementById('approval-banner')),
          };
        })()`);
        metrics.chatStates.push(chatState);
        if (artifactDir) {
          await delay(250);
          const screenshot = await send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(artifactDir, `${mode}-${viewport}-${sidebar}.png`), Buffer.from(screenshot.data, 'base64'));
        }
      }
      await evaluate(`(() => {
        const { state, renderSessions, renderHosts, hostActivityLabel } = layoutFixture;
        const host = state.hosts[0];
        const previous = { active: host.activeTurnsCount, theme: document.documentElement.dataset.theme };
        for (const theme of ['tech', 'business', 'playful']) {
          document.documentElement.dataset.theme = theme;
          for (const [active, expected] of [[0, '在线'], [1, '运行 1'], [4, '运行 4'], [8, '运行 8'], [16, '运行 16']]) {
            host.activeTurnsCount = active;
            renderHosts();
            renderSessions();
            if (hostActivityLabel(host) !== expected) throw new Error('Incorrect host activity label');
            const name = [...document.querySelectorAll('.agent-name')].find((el) => el.textContent === host.displayName);
            if (!name) throw new Error('Missing host activity row');
            const labels = name.closest('.agent-header').querySelectorAll('.agent-type-pill');
            if (labels.length !== Number(active > 0) || (active && labels[0].textContent !== expected)) {
              throw new Error('Incorrect visible host activity');
            }
            if (active && labels[0].scrollWidth > labels[0].clientWidth + 1) throw new Error('Activity label overflow');
            if (document.documentElement.scrollWidth > innerWidth) throw new Error('Activity page overflow');
          }
        }
        host.activeTurnsCount = previous.active;
        if (previous.theme) document.documentElement.dataset.theme = previous.theme;
        else document.documentElement.removeAttribute('data-theme');
        renderHosts();
        renderSessions();
      })()`);
      if (verifyQueuePage) await verifyQueuePage(evaluate, viewport);
      if (verifyAzurePage) await verifyAzurePage(evaluate, viewport, async (name) => {
        if (!artifactDir) return;
        fs.mkdirSync(artifactDir, { recursive: true });
        const screenshot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(artifactDir, `${name}.png`), Buffer.from(screenshot.data, 'base64'));
      });
      if (verifyInboxPage) await verifyInboxPage(evaluate, viewport, async (name) => {
        if (!artifactDir) return;
        fs.mkdirSync(artifactDir, { recursive: true });
        const screenshot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(artifactDir, `${name}.png`), Buffer.from(screenshot.data, 'base64'));
      });
      if (verifyExperiencePage) await verifyExperiencePage(evaluate, viewport);
      if (verifyHandoverPage) await verifyHandoverPage(evaluate, viewport);
      if (verifyDispatchOwnershipPage) await verifyDispatchOwnershipPage(evaluate, viewport);
      await evaluate(`document.querySelector('.sidebar').classList.add('open')`);
      results.push(metrics);
    }
    if (verifyPage) {
      await verifyPage(evaluate);
      // Completion replaces the session list; run after the sidebar's CDP node probes.
      for (const [viewport, touch] of [[360, true], [390, true], [1280, false]]) {
        await send('Emulation.setDeviceMetricsOverride', { width: viewport, height: 900, deviceScaleFactor: 1, mobile: touch });
        await send('Emulation.setTouchEmulationEnabled', { enabled: touch });
        await evaluate(`document.querySelector('.sidebar').classList.remove('open')`);
        await evaluate(`(async () => {
          const { state, renderMessages, handleHubEvent, upsertSessionStream, loadMessages } = layoutFixture;
          const check = (condition, message) => { if (!condition) throw new Error('Reply provenance: ' + message); };
          check(innerWidth === ${viewport}, 'unexpected viewport size');
          const originalFetch = window.fetch;
          try {
            for (const isSuperMaster of [false, true]) {
              const sessionId = 'provenance-${viewport}-' + isSuperMaster;
              const turnId = 'reply-turn';
              const reply = { messageId: 'reply', turnId, role: 'assistant', content: 'Fixture reply',
                nativeResponseIds: ['native-a', 'native-b'],
                executionNode: 'node-0123456789', modelConfirmed: true, effectiveModel: 'gpt-6.3-astra',
                requestedModel: 'auto', reasoningMeta: { requestedEffort: 'high', effectiveEffort: 'high',
                  effortReported: true, selectedMode: 'adaptive', ttftMs: 125, toolCalls: 0 }, durationMs: 32000 };
              const history = [reply, { messageId: 'unconfirmed', role: 'assistant', content: 'Unconfirmed reply',
                requestedModel: 'gpt-5.5', executionNode: 'node-abcdef0123', modelConfirmed: false,
                reasoningMeta: { requestedEffort: 'xhigh', effortFallback: true, isOneTurnOverride: true,
                  policyMode: 'adaptive', selectedMode: 'xhigh' }
              }, { messageId: 'legacy', role: 'assistant', content: 'Old reply',
                modelConfirmed: true, effectiveModel: 'do-not-show' }];
              Object.assign(state, { activeSessionId: sessionId, sessions: [{ sessionId, hostId: 'current-node',
                isSuperMaster, kind: 'direct' }], messages: [], loadingSession: false, syncingSessionState: false,
                pendingApproval: null, pendingQuestion: null, member: null, selectedModel: 'do-not-show' });
              state.sessionStreams.clear();
              state.messagePaging.viewingOlder = false;
              window.fetch = async (url) => {
                const isHistory = String(url).includes('/messages?');
                return { ok: true, json: async () => isHistory ? { messages: structuredClone(history) } : {} };
              };
              upsertSessionStream(sessionId, () => ({ turnId, text: 'Fixture', startedAt: Date.now() - 30000 }));
              renderMessages();
              handleHubEvent({ type: 'turn.done', sessionId, turnId, hostId: 'current-node',
                payload: { executionNode: 'node-badbad1234', effectiveModel: 'do-not-show' } });
              for (let i = 0; i < 100 && !state.messages.some((message) => message.messageId === 'reply'); i++) {
                await Promise.resolve();
              }
              const inspect = () => [...document.querySelectorAll('.reply-provenance')].map((footer) => {
                const row = footer.closest('.msg-row');
                const actions = row.querySelector('.msg-actions');
                check(actions?.querySelector('button'), 'message actions missing');
                check(actions.getBoundingClientRect().bottom <= footer.getBoundingClientRect().top + 1, 'footer overlaps actions');
                check(row.querySelectorAll('.turn-duration-meta, .msg-reasoning-meta').length === 2, 'duplicate metadata');
                check(footer.scrollWidth <= footer.clientWidth + 1 && footer.getBoundingClientRect().right <= innerWidth + 1, 'footer overflow');
                return [...footer.querySelector('summary').children].map((node) => node.textContent);
              });
              const live = inspect();
              check(JSON.stringify(live[0]) === JSON.stringify(['node-0123456789', 'GPT-6.3 Astra', '⚡ 高', '32s']), 'unexpected metadata order or values');
              check(live[1]?.[1].includes('未确认') && live[1]?.[2] === '推理已降级', 'request/downgrade not distinguished');
              check(live[2]?.[0] === '节点未记录' && live[2]?.[1] === '模型未确认' && live[2]?.[3] === '耗时未记录', 'legacy metadata guessed');
              const [detail, downgraded, legacy] = document.querySelectorAll('.reply-provenance');
              check(!detail.open, 'details must start collapsed');
              detail.querySelector('summary').click();
              check(detail.open, 'click did not expand the details');
              const fields = detail.querySelector('dl');
              check(fields.textContent === '执行节点node-0123456789实际模型GPT-6.3 Astra请求模型auto推理策略⚡ 动态请求档位高生效档位高首字延迟125 ms实际耗时32000 ms工具调用数0', 'incorrect expanded fields');
              check(fields.scrollWidth <= fields.clientWidth + 1, 'expanded details overflow');
              check(!downgraded.querySelector('dl').textContent.includes('工具调用数'), 'guessed runner tool count');
              check(downgraded.querySelector('dl').textContent.includes('推理策略🔒 极高（仅本轮）'), 'override policy was not shown');
              check(!legacy.querySelector('dl').textContent.includes('do-not-show'), 'legacy actual model guessed');
              if (!isSuperMaster) {
                handleHubEvent({ type: 'session.history', sessionId, payload: { messages: [{ ...reply,
                  executionNode: 'node-badbad1234', effectiveModel: 'do-not-show', durationMs: 0 },
                { messageId: 'native-a', role: 'assistant', content: 'Fixture' },
                { messageId: 'native-b', role: 'assistant', content: 'reply' },
                { messageId: 'native-only', role: 'assistant', content: 'Native-only reply' }] } });
                check(!state.messages.some((message) => ['native-a', 'native-b'].includes(message.messageId)), 'native segments duplicated');
                check(state.messages.some((message) => message.messageId === 'native-only'), 'native-only reply dropped');
                state.messages = state.messages.filter((message) => message.messageId !== 'native-only');
                renderMessages();
                check(JSON.stringify(inspect()) === JSON.stringify(live), 'native sync replaced persisted attribution');
              }
              state.sessions[0].hostId = 'replacement-node';
              state.messages = [];
              await loadMessages(sessionId, { isPoll: true });
              check(JSON.stringify(inspect()) === JSON.stringify(live), 'history differs after reconnect or host switch');
              check(document.querySelector('.reply-provenance').open, 'refresh lost the expanded disclosure');
              state.sessions[0].kind = 'room';
              renderMessages();
              check(!document.querySelector('.reply-provenance'), 'room rendered a direct-chat footer');
              state.sessions[0].kind = 'direct';
              renderMessages();
            }
          } finally { window.fetch = originalFetch; }
        })()`);
        assert.equal(await evaluate(`(() => {
          const detail = document.querySelector('.reply-provenance');
          detail.open = false;
          const summary = detail.querySelector('summary');
          summary.focus();
          return document.activeElement === summary;
        })()`), true, `${viewport}px reply provenance summary must take focus.`);
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
        assert.equal(await evaluate(`document.querySelector('.reply-provenance').open`), true,
          `${viewport}px reply provenance must open with the keyboard.`);
        console.log(`[verify-web-mobile] Reply provenance verified at ${viewport}px: single chat and Super Master, completion and reload.`);
        if (artifactDir) {
          const screenshot = await send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(artifactDir, `reply-provenance-${viewport}.png`), Buffer.from(screenshot.data, 'base64'));
        }
      }
    }
    return results;
  } finally {
    if (send && socket?.readyState === WebSocket.OPEN) {
      await send('Browser.close').catch(() => { /* The browser may close its socket before replying. */ });
    }
    socket?.close();
    if (browser && browser.exitCode === null) {
      const exited = once(browser, 'exit');
      browser.kill();
      await exited;
    }
    await new Promise((resolve) => server.close(resolve));
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (err) {
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err?.code)) throw err;
    }
  }
}
