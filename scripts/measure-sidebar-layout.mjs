import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

async function measureSessionActionRows({ send, evaluate, viewport, touch }) {
  const one = '.workspace-sessions .tree-session-item:has(.tree-session-actions > button:only-child)';
  const two = '.workspace-sessions .tree-session-item:has(.tree-session-actions > button + button)';
  const room = '.room-list .tree-session-item:has(.tree-session-actions > button + button)';
  const cases = [
    [one, 'current', 1], [two, 'current', 2], [room, 'current', 2],
    [one, 'wrapper-active', 1], [two, 'attention', 2], [two, 'idle', 2],
  ];
  if (touch) cases.push([two, 'narrow', 2]);
  const { root } = await send('DOM.getDocument');
  const originalTheme = await evaluate('document.documentElement.getAttribute("data-theme")');
  const results = [];
  for (const theme of ['tech', 'business', 'playful']) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    for (const [selector, state, count] of cases) {
      const item = `document.querySelector(${JSON.stringify(selector)})`;
      const label = `${viewport}px ${touch ? 'touch' : 'mouse'} ${theme} ${selector === room ? 'room' : 'workspace'} ${state} ${count}-action`;
      const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
      assert.ok(nodeId, `${label}: the real sidebar must render this fixture.`);
      const original = await evaluate(`(() => {
        const item = ${item};
        const row = item.querySelector('.tree-session-row');
        const original = [item.className, row.className, row.getAttribute('aria-current'), item.parentElement.style.inlineSize];
        item.classList.toggle('active', '${state}' === 'wrapper-active');
        item.classList.toggle('state-attention', '${state}' === 'attention');
        row.classList.toggle('state-attention', '${state}' === 'attention');
        if ('${state}' === 'current') row.setAttribute('aria-current', 'true');
        else row.removeAttribute('aria-current');
        if ('${state}' === 'narrow') item.parentElement.style.inlineSize = '180px';
        return original;
      })()`);
      const measure = () => evaluate(`(() => {
        const item = ${item};
        const row = item.querySelector('.tree-session-row');
        const title = row.querySelector('.tree-session-title').getBoundingClientRect();
        const actions = item.querySelector('.tree-session-actions');
        const box = actions.getBoundingClientRect();
        const fade = getComputedStyle(actions, '::before');
        const star = item.querySelector('.favorite-star')?.getBoundingClientRect();
        const buttons = [...actions.querySelectorAll('button')];
        const rowBox = row.getBoundingClientRect();
        const itemStyle = getComputedStyle(item);
        const rowStyle = getComputedStyle(row);
        const actionStyle = getComputedStyle(actions);
        const separate = (a, b) => a.right <= b.left + 0.1 || b.right <= a.left + 0.1
          || a.bottom <= b.top + 0.1 || b.bottom <= a.top + 0.1;
        const centered = (a, b) => Math.abs(a.top + a.bottom - b.top - b.bottom) <= 2;
        return {
          itemBackground: itemStyle.backgroundColor, rowBackground: rowStyle.backgroundColor,
          marked: itemStyle.boxShadow !== 'none' || rowStyle.boxShadow !== 'none',
          actionBackground: actionStyle.backgroundColor, actionImage: actionStyle.backgroundImage,
          fadeBackground: fade.backgroundColor, fadeImage: fade.backgroundImage,
          actionsVisible: actionStyle.opacity === '1' && actionStyle.pointerEvents === 'auto',
          count: buttons.length,
          fitsButtons: Math.abs(box.width - buttons.reduce((sum, button) => sum + button.getBoundingClientRect().width, 0)) <= 0.1,
          rowHeight: rowBox.height, titleWidth: title.width,
          clearOfTitle: separate({ ...box.toJSON(), left: box.left - parseFloat(fade.width) }, title),
          hasStar: Boolean(star),
          starClear: !star || (separate(star, title) && separate(star, box)),
          starAlignedWithActions: !star || centered(star, box),
          singleRow: centered(title, box) && centered(title, rowBox),
          fallbackSpaced: title.top - rowBox.top >= 4 && box.top > title.bottom && rowBox.bottom - box.bottom >= 4,
        };
      })()`);
      const idle = await measure();
      await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
      const hover = await measure();
      await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
      await evaluate(`${item}.querySelector('.room-edit-btn').focus({ preventScroll: true })`);
      const focus = await measure();
      await evaluate(`(() => {
        document.activeElement.blur();
        const item = ${item};
        const row = item.querySelector('.tree-session-row');
        const [className, rowClassName, current, inlineSize] = ${JSON.stringify(original)};
        item.className = className;
        row.className = rowClassName;
        if (current === null) row.removeAttribute('aria-current');
        else row.setAttribute('aria-current', current);
        item.parentElement.style.inlineSize = inlineSize;
      })()`);
      results.push({ label, state, count, star: selector !== room, mobile: touch || viewport <= 768, idle, hover, focus });
    }
  }
  await evaluate(`(() => {
    const theme = ${JSON.stringify(originalTheme)};
    if (theme === null) document.documentElement.removeAttribute('data-theme');
    else document.documentElement.dataset.theme = theme;
  })()`);
  return results;
}

// Native Chromium/CDP keeps the rendered-layout gate dependency-free.
// Contract: https://learn.microsoft.com/microsoft-edge/devtools/protocol/
export async function measureSidebarLayout({ html, css, appJs, i18nJs = fs.readFileSync(new URL('../web/i18n.js', import.meta.url), 'utf8'), brandingJs = fs.readFileSync(new URL('../web/branding.js', import.meta.url), 'utf8'), queueJs, gameRoomJs, mcpSettingsJs, azureJs, inboxJs, artifactDir, verifyPage, verifyQueuePage, verifyAzurePage, verifyInboxPage, verifyExperiencePage, verifyHandoverPage, verifyDispatchOwnershipPage, replyProvenanceViewports = [] }) {
  const composerMenusJs = fs.readFileSync(new URL('../web/composer-menus.js', import.meta.url), 'utf8');
  const timelineJs = fs.readFileSync(new URL('../web/live-stream-timeline.js', import.meta.url), 'utf8');
  const traceJs = fs.readFileSync(new URL('../web/execution-trace.js', import.meta.url), 'utf8');
  const directHistoryJs = fs.readFileSync(new URL('../web/direct-history.js', import.meta.url), 'utf8');
  const favoritesJs = fs.readFileSync(new URL('../web/favorites.js', import.meta.url), 'utf8');
  const lazyLoaderJs = fs.readFileSync(new URL('../web/lazy-loader.js', import.meta.url), 'utf8');
  const codeHighlightJs = fs.readFileSync(new URL('../web/code-highlight.js', import.meta.url), 'utf8');
  const cloudAgentUiJs = fs.readFileSync(new URL('../web/cloud-agent-selectors.js', import.meta.url), 'utf8') + '\n' + fs.readFileSync(new URL('../web/cloud-agent-ui.js', import.meta.url), 'utf8');
  const hostSwitcherJs = fs.readFileSync(new URL('../web/host-switcher.js', import.meta.url), 'utf8');
  const sidebarCollapseJs = fs.readFileSync(new URL('../web/sidebar-collapse.js', import.meta.url), 'utf8');
  const timelineCss = fs.readFileSync(new URL('../web/live-stream-timeline.css', import.meta.url), 'utf8');
  const favoritesCss = fs.readFileSync(new URL('../web/favorites.css', import.meta.url), 'utf8');
  const hostSwitcherCss = fs.readFileSync(new URL('../web/host-switcher.css', import.meta.url), 'utf8');
  const sidebarCollapseCss = fs.readFileSync(new URL('../web/sidebar-collapse.css', import.meta.url), 'utf8');
  const cloudAgentUiCss = fs.readFileSync(new URL('../web/cloud-agent-ui.css', import.meta.url), 'utf8');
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
    } else if (req.url === '/live-stream-timeline.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(timelineCss);
    } else if (req.url === '/favorites.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(favoritesCss);
    } else if (req.url === '/host-switcher.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(hostSwitcherCss);
    } else if (req.url === '/sidebar-collapse.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(sidebarCollapseCss);
    } else if (req.url === '/cloud-agent-ui.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(cloudAgentUiCss);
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
    const protocol = await fetch(`${endpoint}/json/protocol`).then((res) => res.json());
    let pageTarget;
    for (let i = 0; !pageTarget && i < 50; i++) {
      const targets = await fetch(`${endpoint}/json/list`).then((res) => res.json());
      pageTarget = targets.find((target) => target.type === 'page');
      if (!pageTarget) await delay(100);
    }
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Isolated browser page target did not become ready.');
    socket = new WebSocket(pageTarget.webSocketDebuggerUrl);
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
    const installFixture = async () => {
      await evaluate(i18nJs);
      await evaluate(`window.SidebarI18n.setLanguage('zh-CN')`);
      await evaluate(brandingJs);
      await evaluate(queueJs);
      if (gameRoomJs) await evaluate(gameRoomJs);
      if (mcpSettingsJs) await evaluate(mcpSettingsJs);
      if (azureJs) await evaluate(azureJs);
      if (inboxJs) await evaluate(inboxJs);
      await evaluate(composerMenusJs);
      await evaluate(timelineJs);
      await evaluate(traceJs);
      await evaluate(directHistoryJs);
      await evaluate(favoritesJs);
      await evaluate(lazyLoaderJs);
      await evaluate(codeHighlightJs);
      await evaluate(cloudAgentUiJs);
      await evaluate(hostSwitcherJs);
      await evaluate(sidebarCollapseJs);
      await evaluate(appJs.replaceAll(boot, `window.layoutFixture = {
      state, renderSessions, renderHosts, hostTooltip, hostActivityLabel, findActiveSessionLocation, syncComposerActionButtons, renderApproval, renderReadonlyWatchBanner, renderPendingAttachments,
      refreshSessionsStatus, deleteWebSession, currentFavorites, toggleSidebar,
      renderMessages, buildSuperMasterOrders, handleHubEvent, upsertSessionStream, stageCompletedReply,
      loadMessages, loadEarlierMessages, boundMessageWindow, refreshSessionsStatus, loadSessions,
      updateLiveSingleStreamRowInPlace, updateLiveRoomStreamRowInPlace,
      renderHostUpdateBanner,
      renderQueueBanner, renderStreamingControls, showTurnRailPreview,
      serverQueue, queueRequest, beginQueueEdit, finishQueueEdit, enqueueComposerDraft,
      smPanelState, renderSuperMasterLedgerList, renderSuperMasterTopbarBadges,
      rolloverSuperMasterSession, resetSuperMasterSession, openSuperMasterPolicyModal, closeSuperMasterPolicyModal, dispatchTurn, saveDraft, restoreDraft,
      setSuperMasterTestHooks(hooks) {
        const original = { api, selectSession, showTurnRailPreview };
        api = (path, options) => hooks.api(path, options, original.api);
        selectSession = hooks.selectSession
          ? (id, opts) => hooks.selectSession(id, opts, original.selectSession)
          : original.selectSession;
        showTurnRailPreview = hooks.showTurnRailPreview || original.showTurnRailPreview;
        return () => { api = original.api; selectSession = original.selectSession; showTurnRailPreview = original.showTurnRailPreview; };
      },
      setQueueTestDispatch(callback) {
        const original = dispatchTurn;
        dispatchTurn = callback;
        return () => { dispatchTurn = original; };
      },
      get liveTurnTimerInterval() { return liveTurnTimerInterval; },
    };`));
    };
    await installFixture();
    await evaluate(`(() => {
      const { state, renderSessions } = layoutFixture;
      const fixtureStyle = document.createElement('style');
      fixtureStyle.textContent = '.sidebar, .tree-session-row { transition: none; }';
      document.head.appendChild(fixtureStyle);
      const updatedAt = new Date(Date.now() - 13 * 60000).toISOString();
      const title = '[派单] 收紧侧边栏多级嵌套缩进并优化 Session 悬浮操作不挤标题';
      state.member = { memberId: 'sidebar-fixture' };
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
      state.gameRoom.games = [{ gameId: 'fixture-match', gameType: 'undercover', phase: 'playing', round: 1 }];
      state.gameRoom.expandedGameTypes.add('undercover');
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
      // Real clicks in the previous viewport can leave a session row hovered.
      if (!touch) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: viewport - 2, y: 1 });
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
        const wsCounts = [...document.querySelectorAll('.workspace-header .workspace-count')]
          .map((el) => el.getBoundingClientRect())
          .filter((rect) => rect.width > 0)
          .map((rect) => rect.right);
        const topIcons = [...document.querySelectorAll('.sm-entry-icon, .sidebar-section-icon')].map((el) => el.getBoundingClientRect().x);
        const topLabels = [...document.querySelectorAll('.sm-entry-label, .sidebar-section-title')].map((el) => el.getBoundingClientRect().x);
        const guidesMatch = (selectors, expected) => selectors.every((selector) => {
          const lists = [...document.querySelectorAll(selector)].filter((el) => el.getBoundingClientRect().height > 0);
          return lists.length > 0 && lists.every((el) => (parseFloat(getComputedStyle(el).borderLeftWidth) > 0) === expected);
        });
        return {
          viewport: innerWidth, sidebar: q('.sidebar').getBoundingClientRect().width, touch: ${touch},
          widths: rows.map((row) => row.querySelector('.tree-session-title').getBoundingClientRect().width),
          titleX: title.getBoundingClientRect().x,
          wsCounts,
          topIcons, topLabels,
          sectionDividers: [...document.querySelectorAll('.session-list > .sidebar-section')]
            .map((el) => parseFloat(getComputedStyle(el).borderBottomWidth)),
          offlineDivider: getComputedStyle(q('.offline-agents-section')).borderTopStyle,
          noTopGuides: guidesMatch(['.game-entity-list', '.room-list', '.machine-list'], false),
          nestedGuides: guidesMatch(['.machine-children', '.agent-children', '.workspace-sessions', '.game-match-sublist'], true),
          sidebarVisible: Math.abs(q('.sidebar').getBoundingClientRect().x) < 0.1,
          leadingDisclosures: ['.sidebar-section-title-wrap', '.machine-toggle', '.agent-toggle', '.workspace-toggle'].every((selector) => {
            const toggles = [...document.querySelectorAll('button' + selector + '[aria-expanded]')];
            return toggles.length > 0 && toggles.every((toggle) => toggle.firstElementChild?.matches('svg.sidebar-section-chev, svg.machine-chevron, svg.tree-chevron'));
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
      const actionableItems = '.tree-session-item:has(.tree-session-actions)';
      const { nodeIds } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: actionableItems });
      metrics.interactions = [];
      for (let index = 0; index < nodeIds.length; index++) {
        const measureInteraction = () => evaluate(`(() => {
          const item = document.querySelectorAll('${actionableItems}')[${index}];
          const title = item.querySelector('.tree-session-title').getBoundingClientRect();
          const actions = item.querySelector('.tree-session-actions');
          const box = actions?.getBoundingClientRect();
          const separate = (a, b) => a.right <= b.left + 0.1 || b.right <= a.left + 0.1
            || a.bottom <= b.top + 0.1 || b.bottom <= a.top + 0.1;
          return {
            width: title.width,
            actions: actions ? getComputedStyle(actions).opacity : null,
            metadata: item.querySelector('.tree-session-meta') ? getComputedStyle(item.querySelector('.tree-session-meta')).visibility : null,
            clearOfTitle: box ? separate({ ...box.toJSON(), left: box.left - parseFloat(getComputedStyle(actions, '::before').width) }, title) : false,
          };
        })()`);
        const idle = await measureInteraction();
        await send('CSS.forcePseudoState', { nodeId: nodeIds[index], forcedPseudoClasses: ['hover'] });
        const hover = await measureInteraction();
        await send('CSS.forcePseudoState', { nodeId: nodeIds[index], forcedPseudoClasses: [] });
        await evaluate(`document.querySelectorAll('${actionableItems}')[${index}].querySelector('.room-edit-btn').focus()`);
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
      metrics.actionRows = [];
      if (touch || sidebar === 288) {
        metrics.actionRows.push(...await measureSessionActionRows({ send, evaluate, viewport, touch }));
      }
      if (!touch && sidebar === 288) {
        metrics.wideSingleRow = await evaluate(`(() => {
          document.documentElement.style.setProperty('--sidebar-width', '340px');
          const item = document.querySelector('.workspace-sessions .tree-session-item:has(.tree-session-actions)');
          const row = item.querySelector('.tree-session-row').getBoundingClientRect();
          const title = item.querySelector('.tree-session-title').getBoundingClientRect();
          const actions = item.querySelector('.tree-session-actions');
          const box = actions.getBoundingClientRect();
          const separate = (a, b) => a.right <= b.left + 0.1 || b.right <= a.left + 0.1
            || a.bottom <= b.top + 0.1 || b.bottom <= a.top + 0.1;
          const result = {
            rowHeight: row.height,
            titleWidth: title.width,
            clearOfTitle: separate({ ...box.toJSON(), left: box.left - parseFloat(getComputedStyle(actions, '::before').width) }, title),
          };
          document.documentElement.style.setProperty('--sidebar-width', '288px');
          return result;
        })()`);
        await send('Emulation.setDeviceMetricsOverride', { width: 768, height: 900, deviceScaleFactor: 1, mobile: false });
        metrics.narrowDesktop = await evaluate(`(() => {
          const item = document.querySelector('.workspace-sessions .tree-session-item:has(.tree-session-actions)');
          const title = item.querySelector('.tree-session-title').getBoundingClientRect();
          const actions = item.querySelector('.tree-session-actions');
          const box = actions.getBoundingClientRect();
          const separate = (a, b) => a.right <= b.left + 0.1 || b.right <= a.left + 0.1
            || a.bottom <= b.top + 0.1 || b.bottom <= a.top + 0.1;
          return {
            titleWidth: title.width,
            clearOfTitle: separate({ ...box.toJSON(), left: box.left - parseFloat(getComputedStyle(actions, '::before').width) }, title),
          };
        })()`);
        metrics.actionRows.push(...await measureSessionActionRows({ send, evaluate, viewport: 768, touch: false }));
        await send('Emulation.setDeviceMetricsOverride', { width: viewport, height: 900, deviceScaleFactor: 1, mobile: touch });
        // Isolate the hover:none branch above the mobile width breakpoint.
        await evaluate(`document.documentElement.style.setProperty('--sidebar-width', '340px')`);
        await send('Emulation.setTouchEmulationEnabled', { enabled: true });
        assert.ok(await evaluate(`matchMedia('(hover: none)').matches`));
        metrics.actionRows.push(...await measureSessionActionRows({ send, evaluate, viewport, touch: true }));
        await send('Emulation.setTouchEmulationEnabled', { enabled: false });
        await evaluate(`document.documentElement.style.setProperty('--sidebar-width', '${sidebar}px')`);
      }
      await evaluate(`document.querySelector('.session-list').scrollTop = 0`);
      if (artifactDir) {
        fs.mkdirSync(artifactDir, { recursive: true });
        const screenshot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(artifactDir, `sidebar-${viewport}-${sidebar}.png`), Buffer.from(screenshot.data, 'base64'));
      }
      metrics.chatStates = [];
      await evaluate(`layoutFixture.toggleSidebar(false)`);
      for (const mode of ['idle', 'streaming', 'readonly', 'approval']) {
        const chatState = await evaluate(`(() => {
          const { state, syncComposerActionButtons, renderApproval, renderReadonlyWatchBanner, renderPendingAttachments } = layoutFixture;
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
          const messagesEl = document.getElementById('messages'), prevPending = state.pendingAttachments;
          let pendingChipFits = true;
          if (mode === 'idle') {
            state.pendingAttachments = [{ filename: 'Screenshot_2026-12-23-09-06-01-333_com.ss.android.ugc.aweme.lite-edit.jpg', uploading: false }]; renderPendingAttachments();
            const box = document.getElementById('pending-attachments').getBoundingClientRect(), chip = document.querySelector('#pending-attachments .pending-chip'), r = chip?.getBoundingClientRect(), rm = chip?.querySelector('.btn-ghost')?.getBoundingClientRect();
            pendingChipFits = Boolean(r && rm && box.width > 0 && r.width <= box.width + 1 && r.height <= 36 && rm.right <= r.right + 1);
            state.pendingAttachments = prevPending; renderPendingAttachments();
          }
          return {
            mode, overlap, overflow: document.documentElement.scrollWidth > innerWidth || messagesEl.scrollWidth > messagesEl.clientWidth + 1 || [...document.querySelectorAll('.topbar, .composer-toolbar, .readonly-watch-banner, .approval-banner')].some((el) => el.scrollWidth > el.clientWidth + 1),
            messagesOverflowX: getComputedStyle(messagesEl).overflowX, messagesTouchAction: getComputedStyle(messagesEl).touchAction, pendingChipFits,
            textareaAbove: !textarea.width || textarea.bottom <= toolbar.top + 1, textareaFont: getComputedStyle(document.getElementById('prompt-input')).fontSize,
            steerVisible: visible(document.getElementById('steer-btn')), stopVisible: visible(document.getElementById('stop-btn')),
            watchVisible: visible(document.getElementById('readonly-watch-banner')), approvalVisible: visible(document.getElementById('approval-banner')),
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
      await evaluate(`(() => {
        const { state, renderHosts } = layoutFixture;
        const trigger = document.getElementById('host-switcher-btn');
        const menu = document.getElementById('host-switcher-menu');
        const promptInput = document.getElementById('prompt-input');
        if (!trigger || !menu) throw new Error('Missing topbar host switcher elements');
        const mobile = ${viewport} <= 768;
        if (mobile && /Ctrl|Shift|Enter/i.test(promptInput.placeholder)) {
          throw new Error('Mobile composer placeholder must not include desktop keyboard shortcut hints: ' + promptInput.placeholder);
        }
        if (!mobile && !/Ctrl\\+V/.test(promptInput.placeholder)) {
          throw new Error('Desktop composer placeholder missing desktop shortcut hint: ' + promptInput.placeholder);
        }
        renderHosts();
        const triggerRect = trigger.getBoundingClientRect();
        if (mobile && triggerRect.height < 30) {
          throw new Error('Mobile host switcher touch target too small: ' + triggerRect.height);
        }
        if (document.documentElement.scrollWidth > innerWidth + 1) {
          throw new Error('Document overflow before opening host switcher');
        }
        trigger.click();
        if (menu.classList.contains('hidden') || trigger.getAttribute('aria-expanded') !== 'true') {
          throw new Error('Host switcher menu failed to open');
        }
        const rows = [...menu.querySelectorAll('.host-switcher-row')];
        if (rows.length !== state.hosts.length) {
          throw new Error('Host switcher row count mismatch: ' + rows.length + ' vs ' + state.hosts.length);
        }
        const menuRect = menu.getBoundingClientRect();
        if (menuRect.left < -1 || menuRect.right > innerWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1) {
          throw new Error('Host switcher menu overflows viewport: ' + JSON.stringify({ left: menuRect.left, right: menuRect.right, innerWidth }));
        }
        const offlineRow = rows.find((r) => r.dataset.hostId === 'offline');
        if (!offlineRow || !offlineRow.classList.contains('is-offline')) {
          throw new Error('Offline host row missing offline state');
        }
      })()`);
      if (process.env.HOST_SWITCHER_SCREENSHOT_DIR && ((viewport === 360) || (viewport === 1280 && sidebar === 288))) {
        fs.mkdirSync(process.env.HOST_SWITCHER_SCREENSHOT_DIR, { recursive: true });
        await delay(150);
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(process.env.HOST_SWITCHER_SCREENSHOT_DIR, `host-switcher-${viewport}.png`), Buffer.from(shot.data, 'base64'));
      }
      await evaluate(`(() => {
        const trigger = document.getElementById('host-switcher-btn');
        const menu = document.getElementById('host-switcher-menu');
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        if (!menu.classList.contains('hidden') || trigger.getAttribute('aria-expanded') !== 'false') {
          throw new Error('Host switcher menu failed to close on Escape');
        }
      })()`);
      if (verifyQueuePage) await verifyQueuePage(evaluate, viewport);
      if (verifyAzurePage) await verifyAzurePage(evaluate, viewport, async (name) => {
        if (!artifactDir) return;
        fs.mkdirSync(artifactDir, { recursive: true });
        const screenshot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(artifactDir, `${name}.png`), Buffer.from(screenshot.data, 'base64'));
      });
      if (verifyInboxPage) await verifyInboxPage(evaluate, viewport, {
        async capture(name) {
          if (!artifactDir) return;
          fs.mkdirSync(artifactDir, { recursive: true });
          const screenshot = await send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(artifactDir, `${name}.png`), Buffer.from(screenshot.data, 'base64'));
        },
        async activate(selector, keyName = '') {
          const { x, y } = await evaluate(`(() => {
            const node = document.querySelector(${JSON.stringify(selector)});
            node.scrollIntoView({ block: 'center' });
            if (${Boolean(keyName)}) node.focus({ preventScroll: true });
            const rect = node.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          })()`);
          if (keyName) {
            const key = keyName === 'Space' ? { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' }
              : { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' };
            await send('Input.dispatchKeyEvent', { ...key, type: 'keyDown' });
            await send('Input.dispatchKeyEvent', { key: key.key, code: key.code, windowsVirtualKeyCode: key.windowsVirtualKeyCode, type: 'keyUp' });
          } else if (touch) {
            await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          } else {
            await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
            await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
          }
          await evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        },
      });
      if (verifyExperiencePage) await verifyExperiencePage(evaluate, viewport);
      if (verifyHandoverPage) await verifyHandoverPage(evaluate, viewport);
      if (verifyDispatchOwnershipPage) await verifyDispatchOwnershipPage(evaluate, viewport);
      await evaluate(`document.querySelector('.sidebar').classList.add('open')`);
      results.push(metrics);
    }
    if (verifyPage) await verifyPage(evaluate);
    if (!replyProvenanceViewports.length) return results;
    const replyFixtures = [
      { durationMs: 1200 },
      { selectedMode: 'auto', requestedEffort: 'auto' },
      { selectedMode: 'adaptive', classifiedTier: 'high', requestedEffort: 'high', configuredEffort: 'high', configuredModel: 'configured-model' },
      { requestedEffort: 'high', configuredEffort: 'high', configuredModel: 'configured-model', responseEvidence: {
        source: 'primary-assistant-response', model: 'response-model-' + 'm'.repeat(60), effort: 'medium',
      } },
      { effectiveEffort: 'xhigh', effortReported: true },
      { requestedEffort: 'max', configuredEffort: 'max' },
      { configuredEffort: 'max' },
      { requestedEffort: 'high', responseEvidence: { source: 'primary-assistant-response', effort: 'max' } },
      { requestedEffort: 'high', configuredEffort: 'high', effortFallback: true, isOneTurnOverride: true },
    ];
    const showReplies = (mode, kind) => evaluate(`(async () => {
      const { state, renderMessages, loadMessages, stageCompletedReply, upsertSessionStream, setSuperMasterTestHooks } = layoutFixture;
      const kind = ${JSON.stringify(kind)};
      const mode = ${JSON.stringify(mode)};
      const sessionId = 'provenance-' + kind;
      const hostId = 'fixture-node';
      const session = { sessionId, hostId, kind, isSuperMaster: kind === 'super-master', title: 'Provenance fixtures' };
      state.hosts = [{ hostId, displayName: 'Current node name (not reply evidence)', online: true }];
      state.member = { memberId: 'fixture-member' };
      state.sessions = [session];
      state.activeSessionId = sessionId;
      state.selectedHostId = hostId;
      state.messages = [];
      state.pendingApproval = null;
      state.sessionStreams.clear();
      document.getElementById('boot-view').classList.add('hidden');
      document.getElementById('app-view').classList.remove('hidden');
      document.querySelector('.sidebar').classList.remove('open');
      const messages = ${JSON.stringify(replyFixtures)}.map((meta, i) => ({
        sessionId, messageId: 'reply-' + i, turnId: 'turn-' + i, role: 'assistant', seq: i * 2 + 2,
        content: 'Fixture reply ' + i,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, i * 2)).toISOString(),
        ...(![4, 8].includes(i) ? { durationMs: 1200 } : {}),
        ...([3, 4].includes(i) ? { requestedModel: 'selected-model' } : {}),
        effectiveModel: 'legacy-model', modelConfirmed: true,
        reasoningMeta: i === 4 ? meta : { replyNodeAlias: i === 3 ? 'Executing node ' + 'n'.repeat(64) : 'Executing node', ...meta },
      }));
      const prompts = messages.filter((_, i) => i !== 4).map((reply) => ({
        sessionId, messageId: 'prompt-' + reply.turnId, turnId: reply.turnId, role: 'user',
        content: 'Fixture prompt', seq: reply.seq - 1,
        createdAt: new Date(Date.parse(reply.createdAt) - 70000).toISOString(),
      }));
      const restore = setSuperMasterTestHooks({
        api: async (path) => path.includes('/messages') ? { messages: [...prompts, ...messages], hasMore: false } : {},
      });
      try {
        if (mode === 'live') {
          state.messages = [...prompts];
          for (const msg of messages) {
            upsertSessionStream(sessionId, () => ({ turnId: msg.turnId, text: msg.content, hostId }), msg.turnId);
            stageCompletedReply({ turnId: msg.turnId, ts: msg.createdAt, hostId, payload: {
              durationMs: msg.durationMs, reasoningMeta: msg.reasoningMeta,
              replyRequestedModel: msg.requestedModel, effectiveModel: msg.effectiveModel, modelConfirmed: true,
            } }, sessionId, false, true, false);
          }
          state.sessionStreams.clear();
          renderMessages();
        } else {
          await loadMessages(sessionId, { isPoll: mode === 'reconnect' });
        }
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return [...document.querySelectorAll('.reply-provenance')].map((line) => {
          const actions = line.parentElement;
          const box = actions.getBoundingClientRect();
          const visible = (el) => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
          const rects = [...actions.children].filter(visible).map((el) => el.getBoundingClientRect());
          const labels = (buttons) => buttons.map((btn) => btn.querySelector('.msg-action-label')?.textContent || '···');
          return {
            fields: [...line.children].map((el) => el.textContent),
            tooltip: line.title,
            inline: labels([...actions.querySelectorAll('button')].filter(visible)),
            overflowed: labels([...actions.querySelectorAll('button.is-overflowed:not(.msg-action-more)')]),
            clipped: line.scrollWidth > line.clientWidth,
            aligned: line.tagName === 'SPAN' && getComputedStyle(actions).flexWrap === 'nowrap'
              && actions.scrollWidth <= actions.clientWidth + 1 && box.right <= innerWidth + 1
              && rects.every((rect, i) => Math.abs((rect.top + rect.bottom) / 2 - (box.top + box.bottom) / 2) <= 1
                && (!i || rect.left >= rects[i - 1].right - 1)),
          };
        });
      } finally { restore(); }
    })()`);
    const reloadFixture = async () => {
      await send('Page.reload');
      for (let i = 0; !(await evaluate('document.readyState === "complete" && !window.layoutFixture')); i++) {
        assert.ok(i < 100, 'Reply provenance reload did not load a fresh document.');
        await delay(50);
      }
      await installFixture();
    };
    for (const viewport of replyProvenanceViewports) {
      const mobile = viewport <= 768;
      await send('Emulation.setDeviceMetricsOverride', { width: viewport, height: 900, deviceScaleFactor: 1, mobile });
      await send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
      for (const kind of ['direct', 'super-master']) {
        await reloadFixture();
        const label = `${viewport}px ${kind}`;
        const live = await showReplies('live', kind);
        assert.equal(live.length, replyFixtures.length, label);
        for (const { fields } of live) {
          assert.deepEqual(fields.map((field) => field.split('：')[0]), ['模型', '推理', '耗时', '节点'], label);
        }
        assert.deepEqual(live.map((row) => row.fields[1]), [
          '推理：未知', '推理：默认', '推理：高', '推理：中', '推理：未知',
          '推理：最高', '推理：最高', '推理：最高', '推理：未知',
        ], label);
        assert.match(live[3].tooltip, /^模型：response-model-m{60} · 推理：中 · /);
        assert.match(live[0].fields[2], /^耗时：1/);
        assert.match(live[0].fields[3], /^节点：Executing node/);
        assert.equal(live[2].fields[0], '模型：configured-model');
        assert.match(live[3].fields[0], /^模型：response-model/);
        assert.deepEqual(live[4].fields, ['模型：未知', '推理：未知', '耗时：未知', '节点：未知']);
        assert.match(live[5].tooltip, /^模型：未知 · 推理：最高 · /);
        assert.match(live[6].tooltip, /^模型：未知 · 推理：最高 · /);
        assert.match(live[7].tooltip, /^模型：未知 · 推理：最高 · /);
        assert.equal(live[8].fields[2], '耗时：1m 10s');
        assert.match(live[8].tooltip, /时间差，非执行计时.*已回退.*仅本轮覆写/s);
        assert.ok(live.every(({ aligned, fields, tooltip }) => aligned
          && !/未确认|未记录|请求|配置|响应报告/.test(fields.join(' '))
          && !/请求模型|配置模型|响应报告模型|实际模型未报告|请求推理档位|配置推理档位|响应报告推理档位|实际推理档位未报告|模型默认：未指定推理档位/.test(tooltip)), label);
        const reconnect = await showReplies('reconnect', kind);
        const semantics = (rows) => rows.map(({ fields, tooltip }) => ({ fields, tooltip }));
        assert.deepEqual(semantics(reconnect), semantics(live), `${label} reconnect`);
        const primary = ['复制', '引用'];
        const secondary = ['跨会话引用', '复制本轮'];
        assert.deepEqual(reconnect[0].inline, [...primary, '···'], label);
        assert.deepEqual(reconnect[3].inline, [...primary, '···'], label);
        assert.deepEqual(reconnect[3].overflowed, secondary, label);
        assert.ok(reconnect[3].clipped && reconnect.every(({ aligned }) => aligned), label);
        await reloadFixture();
        assert.deepEqual(await showReplies('reload', kind), reconnect, `${label} reload`);
      }
      await reloadFixture();
      assert.deepEqual(await showReplies('reload', 'room'), [], `${viewport}px room rendering stays unchanged`);
      console.log(`[reply-provenance] ${viewport}px: ${replyFixtures.length} fixtures, single chat and Super Master live/reconnect/reload; room excluded`);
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
