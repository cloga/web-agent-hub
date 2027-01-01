import { readFileSync } from 'node:fs';

// Exercise the real main engine at an embed URL, never a parallel chat fixture.
export async function verifyEmbedMode(evaluate, appJs, queueJs, i18nJs, timelineJs, brandingJs) {
  const workspaceShellJs = readFileSync(new URL('../web/workspace-shell.js', import.meta.url), 'utf8');
  const queueCollapseJs = readFileSync(new URL('../web/queue-collapse.js', import.meta.url), 'utf8');
  const composerMenusJs = readFileSync(new URL('../web/composer-menus.js', import.meta.url), 'utf8');
  const traceJs = readFileSync(new URL('../web/execution-trace.js', import.meta.url), 'utf8');
  const directHistoryJs = readFileSync(new URL('../web/direct-history.js', import.meta.url), 'utf8');
  const favoritesJs = readFileSync(new URL('../web/favorites.js', import.meta.url), 'utf8');
  const lazyLoaderJs = readFileSync(new URL('../web/lazy-loader.js', import.meta.url), 'utf8');
  const codeHighlightJs = readFileSync(new URL('../web/code-highlight.js', import.meta.url), 'utf8');
  const cloudAgentSelectorsJs = readFileSync(new URL('../web/cloud-agent-selectors.js', import.meta.url), 'utf8');
  const cloudAgentUiJs = readFileSync(new URL('../web/cloud-agent-ui.js', import.meta.url), 'utf8');
  const sidebarCollapseJs = readFileSync(new URL('../web/sidebar-collapse.js', import.meta.url), 'utf8');
  const attachmentsPreviewJs = readFileSync(new URL('../web/attachments-preview.js', import.meta.url), 'utf8');
  const markdownRenderJs = readFileSync(new URL('../web/markdown-render.js', import.meta.url), 'utf8');
  const adminConsoleJs = readFileSync(new URL('../web/admin-console.js', import.meta.url), 'utf8');
  const workOrdersUiJs = readFileSync(new URL('../web/work-orders-ui.js', import.meta.url), 'utf8');
  const workOrderDetailJs = readFileSync(new URL('../web/work-order-detail.js', import.meta.url), 'utf8');
  const workOrderDispatchJs = readFileSync(new URL('../web/work-order-dispatch.js', import.meta.url), 'utf8');
  const roomMembersUiJs = readFileSync(new URL('../web/room-members-ui.js', import.meta.url), 'utf8');
  const hostUpdateUiJs = readFileSync(new URL('../web/host-update-ui.js', import.meta.url), 'utf8');
  const sidebarReorderJs = readFileSync(new URL('../web/sidebar-reorder.js', import.meta.url), 'utf8');
  const pwaTtsScripts = ['pwa-tts.js', 'pwa-tts-ui.js'].map((n) => readFileSync(new URL(`../web/${n}`, import.meta.url), 'utf8'));
  const messageActionsUiJs = readFileSync(new URL('../web/message-actions-ui.js', import.meta.url), 'utf8');
  const superMasterPolicyUiJs = readFileSync(new URL('../web/super-master-policy-ui.js', import.meta.url), 'utf8');
  const peerControlsUiJs = readFileSync(new URL('../web/peer-controls-ui.js', import.meta.url), 'utf8');
  const boot = 'bootstrap().catch((err) => showBootError(err && err.message));';
  const source = appJs.replaceAll(boot, `window.embedFixture = {
    state, embedState, bootstrapEmbed, loadHosts, selectSession, createNewSession,
    consumeComposerDraft, dispatchTurn, enqueueComposerDraft, snapshotPageContext,
    renderHosts, renderMessages, renderQuestion, renderApproval, renderReadonlyWatchBanner, handleHubEvent,
    syncComposerActionButtons, upsertSessionStream, saveDraft, restoreDraft,
  };`);
  await evaluate(`(async () => {
    let frame;
    let lastFrameError;
    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = document.createElement('iframe');
      candidate.src = '/embed?site=alpha';
      candidate.style.width = '390px';
      candidate.style.height = '900px';
      candidate.style.border = '0';
      await new Promise((resolve) => {
        candidate.addEventListener('load', resolve, { once: true });
        document.body.appendChild(candidate);
      });
      try {
        const cWin = candidate.contentWindow;
        if (cWin && cWin.location && cWin.location.pathname === '/embed' && cWin.document) {
          frame = candidate;
          break;
        }
        lastFrameError = new Error('embed-mode: iframe loaded unexpected pathname ' + (cWin && cWin.location && cWin.location.pathname));
      } catch (err) {
        lastFrameError = err;
      }
      candidate.remove();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!frame) throw lastFrameError || new Error('embed-mode: failed to load same-origin embed iframe');
    const check = (condition, message) => { if (!condition) throw new Error('embed-mode: ' + message); };
    let onMessage;
    try {
      const win = frame.contentWindow;
      const doc = win.document;
      const requests = [];
      const notifications = [];
      onMessage = (event) => {
        if (event.source === win) notifications.push(event.data?.type);
      };
      window.addEventListener('message', onMessage);
      const member = { memberId: 'embed-test', role: 'owner', displayName: 'Owner' };
      const host = { hostId: 'embed-host', agentId: 'embed-host', online: true,
        adapterType: 'copilot-cli', displayName: 'Copilot', models: ['model-one', 'model-two'],
        workspaceId: 'alpha', workspaceTitle: 'Alpha', workspacePath: 'C:\\\\repos\\\\alpha',
        workspaceTree: [{ workspaceId: 'alpha', title: 'Alpha', path: 'C:\\\\repos\\\\alpha', sessions: [] }],
      };
      let sessions = [
        { sessionId: 'embed-single', hostId: host.hostId, workspaceId: 'alpha', title: '组合分析' },
        { sessionId: 'embed-room', kind: 'room', title: 'Alpha 项目群',
          participants: [host.hostId], projectRepo: { repo: 'example-owner/alpha' } },
      ];
      let authenticated = true;
      let configRequests = 0;
      let failConfigAt = -1;
      let queueVersion = 0;
      const queues = new Map();
      win.fetch = async (route, options = {}) => {
        const body = options.body ? JSON.parse(options.body) : null;
        requests.push({ route, body });
        let payload;
        let status = 200;
        if (route.startsWith('/api/embed/config?')) {
          configRequests += 1;
          if (configRequests === failConfigAt) {
            win.dispatchEvent(new win.MessageEvent('message', {
              origin: location.origin, source: window, data: { type: 'wah:hello' },
            }));
            payload = { error: 'Config refresh failed' }; status = 503;
          } else if (!authenticated) { payload = { error: 'Unauthorized' }; status = 401; }
          else payload = { member, agents: [host], sessions, branding: { brand: { en: 'Embed brand', zh: 'Embed brand' } },
            site: { siteId: 'alpha', title: 'Alpha', repo: 'example-owner/alpha',
              repoDisplay: 'example-owner/alpha', allowedOrigins: [location.origin], defaultHostId: host.hostId },
          };
        } else if (route === '/api/pubsub/negotiate') payload = { mode: 'polling' };
        else if (route === '/api/sessions' && options.method === 'POST') {
          const session = { ...body, sessionId: 'embed-created' };
          sessions = [session, ...sessions];
          payload = { session };
        } else if (route.endsWith('/turns')) payload = {
          turnId: 'sent-turn', message: { role: 'user', content: body.prompt, messageId: 'sent-message' },
        };
        else if (route.endsWith('/messages?limit=60')) payload = {
          messages: [], session: sessions.find((session) => route.includes(session.sessionId)),
        };
        else if (route.endsWith('/queue')) {
          const sessionId = decodeURIComponent(route.split('/')[3]);
          const items = queues.get(sessionId) || [];
          if (options.method === 'POST' && !items.some((item) => item.id === body.clientItemId)) {
            items.push({ ...body, id: body.clientItemId, sessionId });
            queues.set(sessionId, items);
          }
          payload = { sessionId, queuedTurns: items, queueVersion: ++queueVersion, editLock: null, queueCollapsed: false };
        }
        else throw new Error('Unexpected embed API: ' + route);
        return new win.Response(JSON.stringify(payload), { status });
      };
      win.alert = (message) => { throw new Error(message); };
      win.eval(${JSON.stringify(i18nJs)});
      win.eval(${JSON.stringify(brandingJs)});
      win.eval(${JSON.stringify(workspaceShellJs)});
      win.eval(${JSON.stringify(queueJs)});
      win.eval(${JSON.stringify(queueCollapseJs)});
      win.eval(${JSON.stringify(timelineJs)});
      win.eval(${JSON.stringify(traceJs)});
      win.eval(${JSON.stringify(composerMenusJs)});
      win.eval(${JSON.stringify(directHistoryJs)});
      win.eval(${JSON.stringify(favoritesJs)});
      win.eval(${JSON.stringify(lazyLoaderJs)});
      win.eval(${JSON.stringify(codeHighlightJs)});
      win.eval(${JSON.stringify(cloudAgentSelectorsJs)});
      win.eval(${JSON.stringify(cloudAgentUiJs)});
      win.eval(${JSON.stringify(sidebarCollapseJs)});
      win.eval(${JSON.stringify(attachmentsPreviewJs)});
      win.eval(${JSON.stringify(markdownRenderJs)});
      win.eval(${JSON.stringify(adminConsoleJs)});
      win.eval(${JSON.stringify(workOrdersUiJs)});
      win.eval(${JSON.stringify(workOrderDetailJs)});
      win.eval(${JSON.stringify(workOrderDispatchJs)});
      win.eval(${JSON.stringify(roomMembersUiJs)});
      win.eval(${JSON.stringify(hostUpdateUiJs)});
      win.eval(${JSON.stringify(sidebarReorderJs)});
      for (const script of ${JSON.stringify(pwaTtsScripts)}) win.eval(script);
      win.eval(${JSON.stringify(messageActionsUiJs)});
      win.eval(${JSON.stringify(superMasterPolicyUiJs)});
      win.eval(${JSON.stringify(peerControlsUiJs)});
      win.eval(${JSON.stringify(source)});
      const f = win.embedFixture;
      authenticated = false;
      await f.bootstrapEmbed();
      check(doc.getElementById('boot-error-text').textContent.includes('新窗口登录'), 'clear login handoff');
      check(doc.getElementById('embed-login-link').target === '_blank', 'login outside iframe');
      authenticated = true;
      failConfigAt = configRequests + 2;
      await f.bootstrapEmbed();
      await new Promise((resolve) => win.setTimeout(resolve, 0));
      check(doc.getElementById('boot-error-text').textContent === 'Config refresh failed', 'partial bootstrap reports failure');
      check(!notifications.includes('wah:ready') && !f.embedState.ready, 'partial bootstrap and hello never announce ready');
      failConfigAt = -1;
      await f.bootstrapEmbed();
      check(doc.title.startsWith('Embed brand'), 'brand is inherited from the authenticated embed config');
      check(doc.body.classList.contains('embed-mode'), 'embed URL activates shared engine');
      check(!doc.getElementById('sidebar').classList.contains('open'), 'sidebar starts closed');
      doc.querySelector('[data-sidebar-disclosure="rooms"]').click();
      check(doc.querySelectorAll('.room-list .tree-session-row').length === 1, 'project room uses main sidebar');
      doc.querySelector('[data-sidebar-disclosure="machines"]').click();
      check(win.getComputedStyle(doc.querySelector('.room-section')).borderBottomWidth === '0px', 'no trailing room divider');
      check(doc.getElementById('model-select').options.length >= 2, 'host models inherited');
      for (const selector of ['.super-master-section', '.game-room-nav-section', '#devices-btn', '#logout-btn']) {
        check(win.getComputedStyle(doc.querySelector(selector)).display === 'none', 'hide global entry ' + selector);
      }
      check(doc.getElementById('sidebar-language-btn').getBoundingClientRect().width > 0,
        'repo-scoped drawer still offers its language switch');
      let rejected = false;
      try { await f.selectSession('unrelated-repo'); } catch { rejected = true; }
      check(rejected, 'reject out-of-scope deep link');
      const context = (origin, source, value) => win.dispatchEvent(new win.MessageEvent('message', {
        origin, source, data: { type: 'wah:context', context: value },
      }));
      context('https://evil.invalid', window, { path: '/evil' });
      context(location.origin, win, { path: '/wrong-source' });
      check(Object.keys(f.embedState.pageContext).length === 0, 'origin AND parent source checked');
      context(location.origin, window, { path: '/portfolio', title: '我的组合', nested: { ignored: true } });
      check(f.snapshotPageContext().path === '/portfolio', 'trusted parent context');
      check(!('nested' in f.snapshotPageContext()), 'primitive context only');
      const checkbox = doc.getElementById('embed-context-enabled');
      checkbox.click();
      check(f.snapshotPageContext() === undefined, 'context opt-out');
      context(location.origin, window, { path: '/portfolio/new', title: '我的组合' });
      check(f.snapshotPageContext() === undefined, 'SPA updates preserve opt-out');
      checkbox.click();
      doc.getElementById('prompt-input').value = '请分析组合';
      const draft = f.consumeComposerDraft();
      context(location.origin, window, { path: '/later' });
      check(draft.prompt === '请分析组合' && draft.pageContext.path === '/portfolio/new', 'snapshot at send/queue time');
      await f.dispatchTurn({ ...draft });
      const sent = requests.findLast((request) => request.route.endsWith('/turns'));
      check(sent.body.prompt === '请分析组合' && sent.body.pageContext.path === '/portfolio/new', 'separate wire context');
      check(!doc.getElementById('messages').textContent.includes('/portfolio/new'), 'no context in bubble');
      f.state.streamingTurnId = 'running-turn';
      doc.getElementById('prompt-input').value = '排队分析';
      await f.enqueueComposerDraft();
      check(f.state.queuedTurns[0].pageContext.path === '/later', 'queued context captured');
      context(location.origin, window, { path: '/after-queue' });
      f.state.streamingTurnId = null;
      const queued = requests.findLast((request) => request.route.endsWith('/queue') && request.body?.clientItemId);
      check(queued.body.prompt === '排队分析' && queued.body.pageContext.path === '/later'
        && f.state.queuedTurns[0].pageContext.path === '/later', 'server queue preserves original separate wire context');
      check(!doc.getElementById('queue-banner').textContent.includes('/later'), 'queue bubble omits invisible page context');
      const dispatched = requests.filter((request) => request.route.endsWith('/turns')).length;
      queues.set('embed-single', []);
      f.handleHubEvent({ type: 'session.queue.updated', sessionId: 'embed-single', payload: {
        sessionId: 'embed-single', queuedTurns: [], queueVersion: ++queueVersion, editLock: null, queueCollapsed: false,
      } });
      check(f.state.queuedTurns.length === 0
        && requests.filter((request) => request.route.endsWith('/turns')).length === dispatched,
        'server auto-drain snapshot never dispatches another browser turn');
      f.handleHubEvent({ type: 'session.queue.updated', sessionId: 'unrelated-repo', payload: {
        sessionId: 'unrelated-repo', queuedTurns: [{ id: 'outside', prompt: 'out of scope' }],
        queueVersion: ++queueVersion, editLock: null, queueCollapsed: false,
      } });
      check(f.state.queuedTurns.length === 0, 'queue events respect embedded repository scope');
      const nativeContext = '<system-reminder>\\n[Page context: untrusted read-only data]\\n{"path":"/hidden"}\\n</system-reminder>\\n\\n';
      f.handleHubEvent({ type: 'session.history', sessionId: 'embed-single', payload: { messages: [
        { role: 'user', messageId: 'native-user', content: nativeContext + '请分析组合' },
        { role: 'user', messageId: 'native-truncated', content: '[attachment prefix]\\n' + nativeContext.slice(0, -30) },
      ] } });
      check(f.state.messages.every((message) => !message.content.includes('/hidden')
        && !message.content.includes('Page context:')), 'native history sanitized before storage and dedup');
      f.handleHubEvent({ type: 'session.message', sessionId: 'embed-single', payload: { message:
        { role: 'user', messageId: 'native-echo', content: nativeContext + 'native echo' },
      } });
      check(f.state.messages.find((message) => message.messageId === 'native-echo')?.content === 'native echo',
        'live native echo sanitized');
      f.saveDraft('embed-single', '草稿保留');
      f.restoreDraft('embed-single', { replace: true });
      check(doc.getElementById('prompt-input').value === '草稿保留', 'main draft memory');
      for (const theme of ['business', 'tech', 'playful']) {
        const select = doc.getElementById('embed-theme');
        select.value = theme;
        select.dispatchEvent(new win.Event('change'));
        check(doc.documentElement.dataset.theme === theme, 'theme ' + theme);
      }
      win.dispatchEvent(new win.StorageEvent('storage', {
        key: 'web_agent_hub_theme:embed-test', newValue: 'business',
      }));
      check(doc.documentElement.dataset.theme === 'business', 'cross-window theme sync');
      f.state.messages = [{ role: 'assistant', content: '| 标的 | 收益 |\\n| --- | --- |\\n| A | 12% |\\n\\n\`\`\`js\\nconst x = 1;\\n\`\`\`' }];
      f.renderMessages();
      check(doc.querySelector('#messages table') && doc.querySelector('#messages pre'), 'main Markdown tables and code');
      f.state.pendingQuestion = { questionId: 'question', drafts: {}, questions: [{ id: 'risk', header: '偏好', question: '选择风险', options: [{ label: '低', value: 'low' }] }] };
      f.renderQuestion();
      check(!doc.getElementById('question-banner').classList.contains('hidden'), 'assistant question card');
      f.state.pendingQuestion = null;
      f.renderQuestion();
      const drawer = doc.querySelector('.sidebar');
      const waitForDrawer = async (open, width) => {
        const label = 'drawer ' + (open ? 'opens' : 'closes') + ' at ' + width;
        check(drawer.classList.contains('open') === open, label + ': toggle state');
        const reachedEdge = () => {
          const { left, right } = drawer.getBoundingClientRect();
          return open ? Math.abs(left) <= 1 : right <= 1;
        };
        // The CSS transition can start on a later frame than the click.
        const deadline = win.performance.now() + 1000;
        while (!reachedEdge() && win.performance.now() < deadline) {
          await new Promise((resolve) => win.setTimeout(resolve, 16));
        }
        check(reachedEdge(), label + ': ' + drawer.getBoundingClientRect().left);
      };
      for (const width of [360, 390, 1280]) {
        frame.style.width = width + 'px';
        await new Promise((resolve) => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
        for (const mode of ['idle', 'streaming', 'readonly', 'approval']) {
          f.state.activeSessionId = 'embed-single';
          f.state.streamingTurnId = mode === 'streaming' ? 'stream' : null;
          f.state.pendingApproval = mode === 'approval' ? { title: '确认操作', summary: '运行测试' } : null;
          const single = f.state.sessions.find((session) => session.sessionId === 'embed-single');
          single.dshSessionId = mode === 'readonly' ? 'native' : '';
          single.agentType = 'copilot';
          f.state.hosts[0].adapterType = 'copilot-cli';
          f.state.hosts[0].workspaceTree[0].sessions = mode === 'readonly'
            ? [{ sessionId: 'native', title: 'Desktop 组合分析', busy: true, source: 'desktop' }] : [];
          f.renderHosts();
          doc.getElementById('prompt-input').value = mode === 'streaming' ? '下一步' : '';
          f.syncComposerActionButtons();
          f.renderReadonlyWatchBanner();
          f.renderApproval();
          const visible = (el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
          const controls = [...doc.querySelectorAll('.topbar a, .topbar button, .composer-toolbar button, .composer-toolbar select, .readonly-watch-banner button, .approval-banner button')].filter(visible);
          const rectangles = controls.map((el) => el.getBoundingClientRect());
          check(!rectangles.some((a, i) => rectangles.slice(i + 1).some((b) =>
            a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1)), width + '/' + mode + ': no control overlap');
          check(doc.documentElement.scrollWidth <= win.innerWidth, width + '/' + mode + ': no page overflow');
          for (const selector of ['.topbar', '.composer-toolbar', '.readonly-watch-banner', '.approval-banner']) {
            const el = doc.querySelector(selector);
            check(el.scrollWidth <= el.clientWidth + 1, width + '/' + mode + ': no toolbar overflow ' + selector);
          }
          if (mode === 'streaming') {
            check(visible(doc.getElementById('steer-btn')) && visible(doc.getElementById('stop-btn')), 'stream controls inherited');
          }
          if (mode === 'readonly') check(visible(doc.getElementById('readonly-watch-banner')), 'desktop watch banner inherited');
          if (mode === 'approval') check(visible(doc.getElementById('approval-banner')), 'approval banner inherited');
          if (width <= 390 && mode !== 'readonly') {
            check(win.getComputedStyle(doc.getElementById('prompt-input')).fontSize === '16px', 'mobile no autozoom');
            check(doc.getElementById('prompt-input').getBoundingClientRect().bottom
              <= doc.querySelector('.composer-toolbar').getBoundingClientRect().top + 1, 'textarea own row');
          }
        }
        doc.getElementById('menu-btn').click();
        await waitForDrawer(true, width);
        doc.getElementById('sidebar-close-btn').click();
        await waitForDrawer(false, width);
      }
      f.state.streamingTurnId = null;
      await f.createNewSession();
      const created = requests.find((request) => request.route === '/api/sessions');
      check(created.body.workspaceId === 'alpha' && created.body.hostId === host.hostId, 'repo-bound new session');
      check(!requests.some((request) => request.route === '/api/hosts'
        || (request.route === '/api/sessions' && !request.body)), 'never load global hosts/sessions');
      win.localStorage.removeItem('web_agent_hub_theme:embed-test');
      win.localStorage.removeItem('web_agent_hub_draft:embed-test:embed-single');
    } finally {
      if (onMessage) window.removeEventListener('message', onMessage);
      frame.remove();
    }
  })()`);
  console.log('[verify-web-mobile] Shared embed engine: auth, repo scope, origin/source, opt-out snapshots, themes, drafts, Markdown, room sidebar and 360/390/1280px states verified.');
}
