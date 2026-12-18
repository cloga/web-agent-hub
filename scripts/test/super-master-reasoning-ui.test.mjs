import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

async function assertReplyFooter(footer, fields, width) {
  await footer.waitFor();
  assert.deepEqual(await footer.locator(':scope > span').allTextContents(), fields);
  assert.doesNotMatch(await footer.textContent(), /未确认|未记录|请求|配置|响应报告/);
  const fits = await footer.evaluate((line) => {
    const row = line.parentElement;
    const box = row.getBoundingClientRect();
    return line.tagName === 'SPAN' && getComputedStyle(row).flexWrap === 'nowrap'
      && row.scrollWidth <= row.clientWidth + 1 && box.right <= innerWidth + 1
      && [...row.children].filter((el) => el.getClientRects().length && getComputedStyle(el).visibility === 'visible')
        .every((el) => {
          const rect = el.getBoundingClientRect();
          return Math.abs((rect.top + rect.bottom) / 2 - (box.top + box.bottom) / 2) <= 1
            && rect.left >= box.left - 1 && rect.right <= box.right + 1
            && (innerWidth > 390 || el.tagName !== 'BUTTON' || rect.height >= 36);
        });
  });
  assert.ok(fits, `${width}px reply footer stays on one bounded row`);
}

test('Super Master timeline handoff and archived phases work on desktop and mobile', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width === 390, serviceWorkers: 'block' });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      const runtimeErrors = [];
      page.on('pageerror', (error) => runtimeErrors.push(error.message));
      const time = '2026-12-15T00:00:00Z';
      const phase = (sessionId, links) => ({
        sessionId, title: sessionId, isSuperMaster: true, hostId: 'host-0', updatedAt: time, ...links,
      });
      const first = phase('first', { archivedAt: time, nextSessionId: 'previous' });
      const previous = phase('previous', { archivedAt: time, previousSessionId: 'first', nextSessionId: 'current' });
      const current = phase('current', { previousSessionId: 'previous' });
      const archived = { ...current, archivedAt: time, nextSessionId: 'handoff' };
      const handoff = phase('handoff', { previousSessionId: 'current' });
      const message = (seq, role, content, extra) => ({ messageId: `m${seq}`, seq, role, content, ...extra });
      const messages = [
        message(2, 'system', '较早的压缩记录', { compactMeta: { runnerEpoch: 2 } }),
        message(3, 'user', 'Review ORCHID today'),
        message(4, 'assistant', 'Other history'),
        message(5, 'system', `最新的压缩记录 ${'LongUnbrokenContext'.repeat(5)}`, { compactMeta: { runnerEpoch: 3 } }),
        message(6, 'system', 'Hidden orchid', { hidden: true, compactMeta: { runnerEpoch: 4 } }),
      ];
      let sessions = [first, previous, current];
      const resetBodies = [];
      const olderPages = [];
      let releaseFailure;
      const failReset = new Promise((resolve) => { releaseFailure = resolve; });
      await page.route('**/api/**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/pubsub/negotiate') return route.fulfill({ json: { mode: 'poll' } });
        if (url.pathname === '/api/sessions') return route.fulfill({ json: { sessions } });
        const history = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
        if (history) {
          const sessionId = history[1];
          const session = sessions.find((item) => item.sessionId === sessionId);
          const before = url.searchParams.get('before');
          if (before) olderPages.push(before);
          return route.fulfill({ json: {
            session,
            messages: sessionId === 'current'
              ? before ? [message(1, 'assistant', 'Earlier orchid')] : messages
              : sessionId === 'handoff' ? [
                message(1, 'system', '已重置并交接', { resetMeta: { previousSessionId: 'current' } }),
                message(2, 'system', '', { resetMeta: {} }),
              ] : sessionId === 'previous' ? [message(1, 'user', 'An archived message')] : [],
            hasMore: sessionId === 'current' && !before,
            nextBeforeCursor: sessionId === 'current' && !before ? 'm2' : null,
          } });
        }
        return route.fulfill({ json: { queuedTurns: [], tasks: [], items: [], workOrders: [] } });
      });
      await page.route('**/api/super-master/session/reset', async (route) => {
        resetBodies.push(route.request().postDataJSON());
        if (resetBodies.length === 1) {
          await failReset;
          return route.fulfill({ status: 409, json: { error: '重置暂未完成' } });
        }
        sessions = [first, previous, archived, handoff];
        return route.fulfill({ json: { session: handoff, previousSession: archived } });
      });
      await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.evaluate(renderLocalState, 'idle');
      await page.evaluate(({ sessions, messages }) => {
        const app = window.uxFixture;
        Object.assign(app.state, { sessions, messages, activeSessionId: 'current', queuedTurns: [
          { id: 'q1', sessionId: 'current' }, { id: 'q2', sessionId: 'current' }, { id: 'q3', sessionId: 'previous' },
        ] });
        app.renderSessions();
        app.renderMessages();
      }, { sessions, messages });

      const inline = page.locator('[data-action="inline-sm-reset"]');
      const dividers = page.locator('.context-compact-divider');
      assert.equal(await inline.count(), 1, `${width}px: only one inline reset action`);
      assert.equal(await dividers.first().textContent(), '较早的压缩记录');
      assert.equal(await dividers.last().locator('[data-action="inline-sm-reset"]').count(), 1);
      assert.equal(await inline.getAttribute('type'), 'button');
      const dialog = page.getByRole('dialog', { name: '重置并交接', exact: true });
      const cancel = dialog.getByRole('button', { name: '取消' });
      const confirm = dialog.getByRole('button', { name: '确认重置并交接' });
      const carry = dialog.getByRole('checkbox', { name: /当前 2 条/ });
      const assertBounds = async (selectors, label) => {
        const overflow = await page.evaluate((selectors) => {
          const nodes = [document.documentElement, ...selectors.flatMap((selector) => [...document.querySelectorAll(selector)])];
          return nodes.filter((node) => node.getClientRects().length && (node.scrollWidth > node.clientWidth
            || node.getBoundingClientRect().left < 0 || node.getBoundingClientRect().right > innerWidth))
            .map((node) => node.id || node.className || node.localName);
        }, selectors);
        assert.deepEqual(overflow, [], `${width}px ${label}`);
      };
      const capture = async (name) => {
        if (process.env.SM_PHASE_ARTIFACT_DIR) {
          await page.screenshot({ path: path.join(process.env.SM_PHASE_ARTIFACT_DIR, `${width}-${name}.png`) });
        }
      };
      if (width === 390) await inline.tap();
      else await inline.click();
      await dialog.waitFor();
      assert.deepEqual(resetBodies, []);
      assert.equal(await carry.isChecked(), true);
      assert.ok(await cancel.evaluate((button) => button === document.activeElement));
      for (const theme of ['tech', 'business', 'playful']) {
        await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
        await assertBounds(['.context-compact-divider', '#sm-inline-reset-dialog'], theme);
        await capture(`confirm-${theme}`);
      }
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.ok(await inline.evaluate((button) => button === document.activeElement));
      await inline.click();
      await carry.uncheck();
      const failure = page.waitForRequest('**/api/super-master/session/reset');
      await confirm.click();
      await failure;
      assert.deepEqual(resetBodies, [{ sessionId: 'current', carryQueue: false }]);
      assert.ok(await confirm.isDisabled() && await cancel.isDisabled());
      await page.keyboard.press('Escape');
      assert.ok(await dialog.isVisible());
      releaseFailure();
      await dialog.getByRole('alert').filter({ hasText: '重置暂未完成' }).waitFor();
      await cancel.click();
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('#prompt-input').fill('Preserved draft');
      await inline.click();
      assert.ok(await carry.isChecked());
      await confirm.click();
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(resetBodies, [{ sessionId: 'current', carryQueue: false }, { sessionId: 'current', carryQueue: true }]);
      assert.equal(await page.locator('#prompt-input').inputValue(), 'Preserved draft');

      const resetBanners = page.locator('.context-reset-divider[role="status"]');
      const revisit = page.getByRole('button', { name: '回看上一阶段', exact: true });
      await revisit.waitFor();
      assert.equal(await resetBanners.count(), 2);
      assert.equal(await revisit.count(), 1);
      await revisit.click();
      await page.waitForURL('**/?session=current');
      const bar = page.getByRole('region', { name: '已归档历史阶段 · 只读' });
      const latest = bar.getByRole('button', { name: '返回当前会话' });
      const back = bar.getByRole('button', { name: '上一阶段', exact: true });
      const forward = bar.getByRole('button', { name: '下一阶段', exact: true });
      const search = bar.getByRole('searchbox', { name: '搜索当前阶段消息' });
      const count = bar.getByRole('status');
      await bar.waitFor();
      assert.equal(await inline.count(), 0);
      assert.equal(await forward.count(), 0, 'current session is not offered as a duplicate next link');
      await page.locator('#composer-wrap').waitFor({ state: 'hidden' });
      await page.getByText('Other history', { exact: true }).waitFor();
      await page.evaluate(() => { window.phaseHistoryBeforeSearch = window.uxFixture.state.messages; });
      await search.fill('  orchid  ');
      await count.filter({ hasText: '1 条匹配' }).waitFor();
      assert.equal(await page.getByText('Other history', { exact: true }).count(), 0);
      assert.ok(await page.evaluate(() => window.phaseHistoryBeforeSearch === window.uxFixture.state.messages));
      await page.getByRole('button', { name: '加载更早消息' }).click();
      await count.filter({ hasText: '2 条匹配' }).waitFor();
      assert.deepEqual(olderPages, ['m2']);
      await search.fill('no match');
      await count.filter({ hasText: '0 条匹配' }).waitFor();
      await bar.getByRole('button', { name: '清除搜索' }).click();
      await page.getByText('Other history', { exact: true }).waitFor();
      await search.fill('orchid');
      await back.click();
      await page.waitForURL('**/?session=previous');
      assert.equal(await search.inputValue(), '');
      await search.fill('archived');
      await count.filter({ hasText: '1 条匹配' }).waitFor();
      for (const theme of ['tech', 'business', 'playful']) {
        await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
        await assertBounds(['#sm-archived-phase', '#sm-archived-phase-search', '.context-compact-divider'], theme);
        await capture(`archived-${theme}`);
      }
      await forward.click();
      await page.waitForURL('**/?session=current');
      assert.equal(await search.inputValue(), '');
      await latest.click();
      await page.waitForURL('**/?session=handoff');
      await bar.waitFor({ state: 'hidden' });
      await revisit.waitFor();
      if (width === 1440) {
        await revisit.click();
        await bar.waitFor();
        await page.locator('.game-room-nav-section .game-entity-main').first().click();
        await bar.waitFor({ state: 'hidden' });
      }
      assert.deepEqual(runtimeErrors, []);
      console.log(`[sm-phases] ${width}×${height}: confirm/cancel, handoff, archive navigation, search/pagination and 3-theme containment`);
    } finally {
      await context.close();
    }
  }
});

async function assertComposerBounds(page, width, { oneRow = false } = {}) {
  const layout = await page.locator('.composer-toolbar').evaluate((bar) => {
    const toolbar = bar.getBoundingClientRect();
    const input = document.getElementById('prompt-input').getBoundingClientRect();
    const controls = [...bar.querySelectorAll('button, select')].filter((el) => el.getClientRects().length);
    const boxes = controls.map((el) => el.getBoundingClientRect());
    return {
      height: toolbar.height,
      oneRow: boxes.length > 0 && boxes.every((box) =>
        Math.abs((box.top + box.bottom) - (boxes[0].top + boxes[0].bottom)) < 2),
      minTarget: Math.min(...boxes.map((box) => Math.min(box.width, box.height))),
      noOverflow: input.bottom <= toolbar.top && bar.scrollWidth <= bar.clientWidth + 1
        && document.documentElement.scrollWidth <= innerWidth + 1
        && boxes.every((box) => box.left >= toolbar.left - 1 && box.right <= toolbar.right + 1
          && box.top >= toolbar.top - 1 && box.bottom <= toolbar.bottom + 1),
      noOverlap: boxes.every((box, i) => boxes.slice(i + 1).every((next) =>
        box.right <= next.left + 1 || next.right <= box.left + 1 || box.bottom <= next.top + 1 || next.bottom <= box.top + 1)),
    };
  });
  assert.ok(layout.noOverflow && layout.noOverlap, `${width}px: ${JSON.stringify(layout)}`);
  if (width <= 390) assert.ok(layout.minTarget >= 44, `${width}px: ${JSON.stringify(layout)}`);
  if (oneRow) assert.ok(layout.oneRow && layout.height <= 44, `${width}px: ${JSON.stringify(layout)}`);
}

async function assertMenuTypography(menu, width, count) {
  const { fontFamily, title, options, fits } = await menu.evaluate((panel) => {
    const type = (el) => {
      const { fontFamily, fontSize, lineHeight, fontWeight } = getComputedStyle(el);
      return { fontFamily, fontSize, lineHeight, fontWeight };
    };
    const bounds = panel.getBoundingClientRect();
    return {
      fontFamily: getComputedStyle(document.body).fontFamily,
      title: type(panel.querySelector('.composer-menu-title')),
      fits: bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight
        && panel.scrollWidth <= panel.clientWidth + 1,
      options: [...panel.querySelectorAll('.composer-menu-option')].filter((el) => el.getClientRects().length).map((el) => {
        const label = el.querySelector('strong') ?? el.querySelector('span') ?? el;
        const subtitle = el.querySelector('small:not(.hidden)');
        const box = el.getBoundingClientRect();
        const range = document.createRange();
        const lines = [label, ...(subtitle ? [subtitle] : [])].flatMap((node) => {
          range.selectNodeContents(node);
          return [...range.getClientRects()];
        });
        return { label: label.textContent.trim(), ...type(label), subtitle: subtitle && type(subtitle),
          x: lines[0]?.left, height: box.height, fits: lines.length === (subtitle ? 2 : 1)
            && lines.every((line) => line.left >= box.left && line.right <= Math.min(box.right, bounds.right)
              && line.top >= Math.max(box.top, bounds.top) && line.bottom <= Math.min(box.bottom, bounds.bottom)) };
      }),
    };
  });
  assert.equal(options.length, count);
  for (const { label, subtitle, x, height, fits: textFits, ...type } of options) {
    const info = `${width}px ${label}`;
    assert.deepEqual(type, { fontFamily, fontSize: '13px', lineHeight: '16.25px', fontWeight: '600' }, info);
    if (subtitle) assert.deepEqual(subtitle, { ...title, fontWeight: '400' }, `${info}: secondary typography`);
    assert.ok(textFits && height >= (width <= 390 ? 44 : 36), `${info}: intact text and touch target`);
    assert.ok(Math.abs(x - options[0].x) < 1, `${info}: labels share a leading edge`);
  }
  assert.deepEqual(title, { fontFamily, fontSize: '12px', lineHeight: '15px', fontWeight: '600' });
  assert.ok(fits, `${width}px: menu stays inside the viewport`);
  return options.map(({ label, fontFamily, fontSize, lineHeight, fontWeight }) => ({ label, fontFamily, fontSize, lineHeight, fontWeight }));
}

test('compact composer: keyboard and touch layout, scoped preferences and legacy one-turn behavior', async (t) => {
  const site = await serveLocalSite();
  let browser;
  try {
    browser = await launchBrowser();
    for (const width of [360, 390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width <= 390, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        const runtimeErrors = [];
        page.on('pageerror', (err) => runtimeErrors.push(err.message));
        await page.addInitScript(() => {
          window.__unhandledRejections = [];
          window.addEventListener('unhandledrejection', (ev) => {
            window.__unhandledRejections.push(String(ev.reason?.stack || ev.reason || 'unknown'));
          });
        });

        const savedPolicy = {
          reasoningEffort: 'xhigh',
          localEditPolicy: 'orchestrate_only',
          delegationMode: 'strict',
          verificationMode: 'strict',
          actionRules: {},
          customGuards: [],
          capabilityPacks: [],
        };
        const policyPuts = [];
        const preferencePatches = [];
        const savedPreferences = {};
        const turnPosts = [];
        const hostCommands = [];

        await page.route('**/api/toolkit-catalog', (route) => route.fulfill({ json: { toolkits: [] } }));
        await page.route('**/api/realtime/negotiate**', (route) => route.fulfill({
          status: 503,
          json: { error: 'disabled in ui test' },
        }));
        await page.route('**/api/pubsub/command', (route) => {
          hostCommands.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true } });
        });
        await page.route('**/api/super-master/**', async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.pathname.endsWith('/policy')) {
            if (req.method() === 'PUT') {
              const body = req.postDataJSON();
              policyPuts.push(body);
            }
            await route.fulfill({ json: { ok: true, policy: savedPolicy, activeGuardCount: 0 } });
            return;
          }
          if (url.pathname.endsWith('/work-orders')) {
            await route.fulfill({ json: { ok: true, workOrders: [], offset: 0, total: 0, hasMore: false } });
            return;
          }
          await route.fulfill({ json: { ok: true, workOrders: [], items: [], policy: savedPolicy, tasks: [] } });
        });
        await page.route(/\/api\/sessions\/sm-1$/, (route) => {
          assert.equal(route.request().method(), 'PATCH');
          const { chatPreferences } = route.request().postDataJSON();
          preferencePatches.push(chatPreferences);
          for (const [field, { expectedRevision, value }] of Object.entries(chatPreferences)) {
            assert.equal(expectedRevision, savedPreferences[field]?.revision ?? 0);
            savedPreferences[field] = { revision: expectedRevision + 1, value };
          }
          return route.fulfill({ json: { session: { sessionId: 'sm-1', chatPreferences: savedPreferences } } });
        });
        await page.route('**/api/sessions/sm-1/queue**', (route) => route.fulfill({
          json: { queued: [], active: [] },
        }));
        await page.route('**/api/sessions/sm-1/turns', async (route) => {
          const body = route.request().postDataJSON();
          turnPosts.push(body);
          await route.fulfill({
            status: 202,
            json: {
              turnId: 't_sm_1',
              message: { messageId: 'm_u_1', role: 'user', content: body.prompt, createdAt: new Date().toISOString() },
            },
          });
        });
        await page.route('**/api/sessions/sm-1/messages**', (route) => route.fulfill({
          json: {
            messages: [
              {
                messageId: 'm_a_1',
                role: 'assistant',
                content: '已为您核查完毕。',
                durationMs: 3200,
                createdAt: new Date().toISOString(),
                reasoningMeta: {
                  replyNodeAlias: 'Super Master completion node',
                  policyMode: 'adaptive',
                  selectedMode: 'adaptive',
                  classifiedTier: 'high',
                  requestedEffort: 'high',
                  effectiveEffort: 'high',
                  isOneTurnOverride: false,
                },
              },
            ],
            hasMore: false,
          },
        }));

        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(() => window.uxFixture.renderHosts());
        await assertComposerBounds(page, width, { oneRow: true });

        const more = page.locator('#composer-more-btn');
        const moreMenu = page.locator('#composer-more-menu');
        const reasoning = page.locator('#sm-reasoning-btn');
        const reasoningMenu = page.locator('#sm-reasoning-menu');
        const prompt = page.locator('#prompt-input');
        const model = page.locator('#model-select');
        assert.equal(await page.locator('#sm-behavior-reasoning-select').count(), 0);
        assert.equal(await page.locator('#sm-settings-model-select').count(), 0, 'only the composer edits the chat model');

        assert.equal(await model.isDisabled(), true);
        assert.match(await model.getAttribute('aria-label'), /模型列表不可用/);
        assert.match(await reasoning.getAttribute('aria-label'), /不可调整/);
        const chooser = page.waitForEvent('filechooser');
        await page.locator('#attach-btn').click();
        await chooser;

        await prompt.fill('Preserve this synthetic draft');
        await more.focus();
        await page.keyboard.press('Enter');
        await moreMenu.waitFor({ state: 'visible' });
        assert.equal(await page.locator(':focus').getAttribute('id'), 'mcp-settings-btn');
        const moreStyles = await assertMenuTypography(moreMenu, width, 5);
        assert.ok(await moreMenu.getByRole('group').evaluate((group) => parseFloat(getComputedStyle(group).borderTopWidth) > 0),
          'execution modes are separated from composer actions');
        t.diagnostic(`${width}px More (no clipping/wrapping): ${JSON.stringify(moreStyles)}`);
        await page.keyboard.press('Escape');
        assert.equal(await more.getAttribute('aria-expanded'), 'false');
        assert.equal(await page.locator(':focus').getAttribute('id'), 'composer-more-btn');
        await page.keyboard.press('Space');
        await page.keyboard.press('End');
        await page.keyboard.press('ArrowUp');
        assert.equal(await page.locator(':focus').getAttribute('data-mode'), 'hitl');
        await page.keyboard.press('Enter');
        assert.match(await more.getAttribute('aria-label'), /改前确认/);
        assert.equal(await page.evaluate(() => localStorage.getItem('hub_exec_mode_v2')), 'hitl');
        await more.click();
        const mcpCommand = page.waitForRequest((req) => req.url().endsWith('/api/pubsub/command'));
        await page.locator('#mcp-settings-btn').click();
        assert.deepEqual((await mcpCommand).postDataJSON(), { hostId: 'host-0', sessionId: 'chat', type: 'mcp.list', payload: {} });
        await page.locator('#mcp-settings-modal').waitFor({ state: 'visible' });
        assert.equal(await page.locator(':focus').getAttribute('id'), 'mcp-settings-close');
        await page.keyboard.press('Escape');
        await page.locator('#mcp-settings-modal').waitFor({ state: 'hidden' });
        assert.equal(await page.locator(':focus').getAttribute('id'), 'composer-more-btn');
        await more.click();
        await page.locator('#chat-title').click();
        assert.equal(await more.getAttribute('aria-expanded'), 'false');
        assert.equal(await prompt.inputValue(), 'Preserve this synthetic draft');

        await reasoning.focus();
        await page.keyboard.press('Enter');
        assert.equal(await page.locator(':focus').getAttribute('aria-disabled'), 'true');
        assert.equal(await reasoningMenu.getByRole('menuitemradio').count(), 0);
        await page.keyboard.press('Escape');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'sm-reasoning-btn');

        // Use the ordinary session selection flow for Super Master.
        const diag = await page.evaluate(() => {
          const { state, renderSessions } = window.uxFixture;
          state.member = { memberId: 'owner-1', displayName: 'Owner', role: 'owner' };
          state.hosts = [{
            hostId: 'host-1',
            displayName: 'Probe Copilot',
            adapterType: 'copilot-cli',
            online: true,
            workspaceTree: [],
            models: ['ExampleProvider/legacy-model', 'ExampleProvider/A-very-long-model-name-for-testing-truncation'],
            copilotQuota: { fetchedAt: new Date().toISOString(), quotaSnapshots: { chat: { isUnlimitedEntitlement: true } } },
          }];
          state.sessions.unshift({
            sessionId: 'sm-1',
            hostId: 'host-1',
            memberId: 'owner-1',
            title: 'Super Master',
            kind: 'direct',
            isSuperMaster: true,
            preferredModel: 'ExampleProvider/legacy-model',
            agentType: 'copilot-cli',
            updatedAt: '2026-12-14T00:00:00Z',
          });
          renderSessions();
          const entryBtn = document.querySelector('.sm-entry-btn');
          if (!entryBtn) throw new Error('Missing .sm-entry-btn in sidebar');
          entryBtn.click();
          const picker = document.getElementById('sm-reasoning-picker');
          return {
            activeSessionId: state.activeSessionId,
            pickerClass: picker ? picker.className : null,
            composerClass: document.getElementById('composer-form')?.className || null,
            rejections: window.__unhandledRejections || [],
          };
        });
        assert.equal(diag.activeSessionId, 'sm-1', `${width}px: expected activeSessionId=sm-1, got ${JSON.stringify(diag)} errors=${JSON.stringify(runtimeErrors)}`);
        assert.equal(diag.pickerClass?.includes('hidden'), false, `${width}px: picker should not be hidden: ${JSON.stringify(diag)} errors=${JSON.stringify(runtimeErrors)}`);

        await page.locator('#sm-reasoning-picker:not(.hidden)').waitFor({ timeout: 8000 });

        await page.getByRole('button', { name: /Super Master 策略：极高/ }).waitFor();
        const quota = moreMenu.locator('#copilot-quota-group');
        await more.click();
        assert.equal(await quota.getAttribute('data-quota-state'), 'unlimited', 'Super Master falls back to Chat when Premium is absent');
        assert.match(await quota.textContent(), /Chat · 不限量/);
        await page.evaluate(() => {
          const send = (turnId, offset, payload) => window.uxFixture.handleHubEvent({
            type: 'turn.done', sessionId: 'sm-1', hostId: 'host-1', turnId,
            ts: Date.now() + offset, payload: { length: 0, participantId: 'sm_epoch_1', ...payload },
          });
          send('sm-usage', 0, { copilotUsage: { currentTokens: 25, tokenLimit: 100 } });
          send('sm-watch-report', 1, {});
        });
        assert.match(await quota.textContent(), /25 \/ 100 tokens/);
        await page.keyboard.press('Escape');
        assert.equal((await reasoning.textContent()).trim(), '', 'reasoning is icon only');
        const modelId = 'ExampleProvider/A-very-long-model-name-for-testing-truncation';
        assert.match(await model.getAttribute('aria-label'), /ExampleProvider\/legacy-model/);
        await model.selectOption({ label: 'A-very-long-model-name-for-testing-truncation' });
        await page.getByRole('combobox', { name: /A-very-long-model-name-for-testing-truncation.*已生效/ }).waitFor();
        assert.deepEqual(preferencePatches.at(-1), { model: { expectedRevision: 0, value: { mode: 'pinned', id: modelId } } });
        assert.equal(await page.evaluate(() => localStorage.getItem('web_agent_hub_model:host-1')), null);
        assert.ok((await model.boundingBox()).x < (await reasoning.boundingBox()).x, 'model precedes reasoning');
        await assertComposerBounds(page, width, { oneRow: true });

        await assertReplyFooter(page.locator('.reply-provenance'), [
          '模型：未知', '推理：未知', '耗时：3s', '节点：Super Master completion node',
        ], width);
        const slider = await reasoning.locator('svg[aria-hidden="true"] path').getAttribute('d');

        // The composer persists intent without changing shared policy.
        await reasoning.focus();
        await page.keyboard.press('Space');
        await reasoningMenu.waitFor();
        const adaptive = reasoningMenu.getByRole('menuitemradio', { name: /^动态/ });
        assert.equal(await adaptive.locator('svg[aria-hidden="true"] path').getAttribute('d'), slider);
        assert.equal(await page.locator(':focus').getAttribute('id'), 'sm-reasoning-once-toggle');
        const reasoningStyles = await assertMenuTypography(reasoningMenu, width, 8);
        t.diagnostic(`${width}px reasoning override: ${JSON.stringify(reasoningStyles[0])}`);

        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await page.getByRole('button', { name: /推理深度：动态.*已保存.*极高/ }).waitFor();
        assert.deepEqual(preferencePatches.at(-1), { reasoning: { expectedRevision: 0, value: { mode: 'adaptive' } } });
        assert.deepEqual(policyPuts, []);
        assert.equal(await reasoning.locator('svg path').getAttribute('d'), slider);

        // The layout change must not change the existing request or reset timing.
        await reasoning.click();
        await page.locator('#sm-reasoning-once-toggle').click();
        await page.locator('.composer-reasoning-option[data-effort="low"]').click();
        await page.getByRole('button', { name: /推理深度：低 · 仅本轮/ }).waitFor();
        assert.equal(await reasoning.locator('svg path').getAttribute('d'), slider);

        await prompt.fill('Synthetic quick check');
        await page.locator('#send-btn').click();
        await page.getByRole('button', { name: /推理深度：动态.*已保存.*极高/ }).waitFor();
        assert.equal(turnPosts.at(-1)?.reasoningEffort, 'low');
        assert.equal(turnPosts.at(-1)?.model, undefined, 'the API applies the saved model without a one-turn override');
        assert.equal(turnPosts.at(-1)?.executionMode, 'hitl');

        await more.click();
        const autopilot = moreMenu.getByRole('menuitemradio', { name: /^Autopilot/ });
        assert.ok(await autopilot.locator('svg[aria-hidden="true"] polygon').getAttribute('points'));
        await autopilot.click();
        assert.equal(await more.getAttribute('data-mode'), 'autopilot');
        assert.match(await more.getAttribute('aria-label'), /Autopilot/);
        assert.equal(await more.locator('.mode-icon').count(), 0, 'more button shows only three dots without lightning badge');
        assert.equal(await more.locator('svg').count(), 1, 'more button renders a single three-dot icon');

        const originalTheme = await page.locator('html').getAttribute('data-theme');
        for (const theme of ['business', 'tech']) {
          for (const collapsed of [false, true]) {
            await page.evaluate(({ theme, collapsed }) => {
              const { state, renderQueueBanner } = window.uxFixture;
              document.documentElement.dataset.theme = theme;
              state.queuedTurns = ['First synthetic draft', 'Second synthetic draft'].map((prompt, i) =>
                ({ id: `draft-${i}`, sessionId: state.activeSessionId, prompt, attachments: [] }));
              state.queueCollapsed = collapsed;
              renderQueueBanner();
            }, { theme, collapsed });
            const steer = page.getByRole('button', { name: '立即插队第 1 条', exact: true });
            await steer.waitFor({ state: 'visible' });
            const arrow = await steer.locator('svg[aria-hidden="true"] path').getAttribute('d');
            assert.ok(arrow && arrow !== slider);
            assert.equal((await steer.textContent()).trim(), collapsed ? '插队' : '立即插队');
            await assertComposerBounds(page, width);
            if (process.env.COMPOSER_SCREENSHOT_DIR) {
              await page.screenshot({ path: path.join(process.env.COMPOSER_SCREENSHOT_DIR,
                `${theme}-${width}-${collapsed ? 'collapsed' : 'expanded'}.png`) });
            }
          }
          if (width <= 390) await more.tap();
          else await more.click();
          await assertMenuTypography(moreMenu, width, 5);
          if (process.env.COMPOSER_SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(process.env.COMPOSER_SCREENSHOT_DIR, `${theme}-${width}-more.png`) });
          }
          await page.keyboard.press('Escape');
        }
        await page.evaluate((theme) => {
          if (theme === null) document.documentElement.removeAttribute('data-theme');
          else document.documentElement.dataset.theme = theme;
          const { state, renderQueueBanner } = window.uxFixture;
          state.queuedTurns = [];
          state.queueCollapsed = false;
          renderQueueBanner();
        }, originalTheme);

        await page.setViewportSize({ width, height: 420 });
        await page.evaluate(() => {
          const app = window.uxFixture;
          app.state.streamingTurnId = 't_sm_1';
          app.state.pendingApproval = { title: 'Synthetic approval', summary: 'Confirm the local check' };
          app.state.pendingAttachments = [{ name: 'synthetic.txt', url: '/synthetic.txt', size: 12, mimeType: 'text/plain' }];
          app.state.pendingReplyTo = { messageId: 'm_a_1', senderName: 'Probe', snippet: 'Synthetic quote' };
          if (innerWidth <= 390) document.documentElement.style.fontSize = '200%';
          app.renderPendingAttachments();
          app.renderReplyQuoteBanner();
          app.renderApproval();
          app.syncComposerActionButtons();
        });
        await prompt.fill('Synthetic draft while streaming');
        for (const selector of ['#send-btn[aria-label="排队"]', '#steer-btn', '#stop-btn',
          '.approval-banner', '#pending-attachments', '.reply-quote-banner']) {
          await page.locator(selector).waitFor({ state: 'visible' });
        }
        await assertComposerBounds(page, width);
        await reasoning.click();
        await page.locator('#sm-reasoning-once-toggle').click();
        await page.locator('.composer-reasoning-option[data-effort="medium"]').click();
        await page.locator('#send-btn').click();
        await page.getByText('旧版仅本轮推理不支持排队，请关闭覆写后加入队列。', { exact: true }).waitFor();
        await page.locator('#steer-btn').click();
        await page.getByText('旧版仅本轮推理不支持插队，请先关闭覆写。', { exact: true }).waitFor();
        assert.equal(await prompt.inputValue(), 'Synthetic draft while streaming');
        assert.equal(turnPosts.length, 1);
        await reasoning.click();
        await page.locator('#sm-reasoning-once-toggle').click();
        await page.keyboard.press('Escape');
        await reasoning.click();
        const menuBox = await reasoningMenu.boundingBox();
        assert.ok(menuBox.y >= 0 && menuBox.y + menuBox.height <= 420, `short viewport menu: ${JSON.stringify(menuBox)}`);
        await page.locator('#sm-reasoning-status').click();
        await page.keyboard.down('Escape');
        await page.keyboard.down('Escape');
        await page.keyboard.up('Escape');
        assert.equal(await reasoning.getAttribute('aria-expanded'), 'false', 'Escape closes an open menu even after its heading is clicked');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'sm-reasoning-btn');
        await page.locator('#stop-btn').waitFor({ state: 'visible' });
        assert.ok(!hostCommands.some(({ type }) => type === 'turn.cancel'), 'Escape closes the menu, not the turn');
        assert.equal(await prompt.inputValue(), 'Synthetic draft while streaming');

        await page.evaluate(renderLocalState, 'readonly');
        await page.locator('#readonly-watch-banner').waitFor({ state: 'visible' });
        await more.waitFor({ state: 'hidden' });

        assert.deepEqual(runtimeErrors, [], `${width}px: zero pageerror expected`);
      } finally {
        await context.close();
      }
    }
  } finally {
    if (browser) await browser.close();
    await site.close();
  }
});

test('composer preferences reload per session and automatic model uses the existing submission and queue contract', async () => {
  const site = await serveLocalSite();
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    const memberId = 'probe';
    const sessions = ['a', 'b'].map((sessionId) => ({
      sessionId, memberId, hostId: 'host-0', workspaceId: 'repo', kind: 'direct', title: `Fixture ${sessionId}`,
    }));
    const requests = [];
    let releaseRename;
    const renameReleased = new Promise((resolve) => { releaseRename = resolve; });
    const inheritedModel = 'Provider/legacy';
    const pendingModel = 'Provider/unverified';
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/api/sessions') return route.fulfill({ json: { sessions } });
      if (request.method() === 'PATCH') {
        const session = sessions.find((item) => path === `/api/sessions/${item.sessionId}`);
        const { title, chatPreferences } = request.postDataJSON();
        if (typeof title === 'string') {
          session.title = title;
          const snapshot = structuredClone(session);
          await renameReleased;
          return route.fulfill({ json: { session: snapshot } });
        }
        requests.push({ path, chatPreferences });
        for (const [field, { expectedRevision, value }] of Object.entries(chatPreferences)) {
          if (expectedRevision !== (session.chatPreferences?.[field]?.revision ?? 0)) {
            return route.fulfill({ status: 409, json: { code: 'CHAT_PREFERENCES_CONFLICT', error: 'Concurrent edit' } });
          }
          session.chatPreferences = { ...session.chatPreferences, [field]: { revision: expectedRevision + 1, value } };
        }
        return route.fulfill({ json: { session } });
      }
      if (request.method() === 'POST' && path.endsWith('/turns')) {
        const body = request.postDataJSON();
        requests.push({ path, body });
        return route.fulfill({ status: 202, json: { turnId: 'fixture-turn', message: { role: 'user', content: body.prompt } } });
      }
      if (request.method() === 'POST' && path.endsWith('/queue')) requests.push({ path, body: request.postDataJSON() });
      return route.fulfill({ json: { sessionId: 'a', queueVersion: 1, queuedTurns: [], messages: [] } });
    });
    const open = async (id) => {
      await page.evaluate(renderLocalState, 'idle');
      await page.evaluate(async ({ id, inheritedModel, pendingModel }) => {
        const { state, loadSessions } = window.uxFixture;
        state.hosts[0].models = [inheritedModel, pendingModel, inheritedModel];
        localStorage.setItem('web_agent_hub_model:host-0', inheritedModel);
        await loadSessions(id);
      }, { id, inheritedModel, pendingModel });
    };
    const model = page.locator('#model-select');
    const reasoning = page.locator('#sm-reasoning-btn');

    await page.goto(site.url);
    await open('a');
    await page.getByRole('combobox', { name: /Provider\/legacy/ }).waitFor();
    assert.deepEqual(await model.locator('option').evaluateAll((options) =>
      options.map(({ value, textContent }) => [value, textContent])),
    [['', '默认模型（自动）'], [inheritedModel, 'legacy'], [pendingModel, 'unverified']]);
    await model.selectOption({ value: '' });
    await page.getByRole('combobox', { name: /默认模型（自动）/ }).waitFor();
    await reasoning.click();
    const savedReasoning = page.waitForResponse((response) =>
      response.request().method() === 'PATCH' && response.request().postDataJSON()?.chatPreferences?.reasoning);
    await page.locator('#sm-reasoning-options [data-effort="auto"]').click();
    assert.ok((await savedReasoning).ok());
    assert.deepEqual(requests.slice(0, 2), [
      { path: '/api/sessions/a', chatPreferences: { model: { expectedRevision: 0, value: { mode: 'automatic' } } } },
      { path: '/api/sessions/a', chatPreferences: { reasoning: { expectedRevision: 0, value: { mode: 'model-default' } } } },
    ]);

    await page.evaluate(() => window.uxFixture.selectSession('b'));
    await page.getByRole('combobox', { name: /Provider\/legacy/ }).waitFor();
    await reasoning.click();
    await page.locator('#sm-reasoning-menu [data-effort="inherit"][aria-checked="true"]').waitFor();
    await page.reload();
    await open('a');
    await page.getByRole('combobox', { name: /默认模型（自动）/ }).waitFor();
    await reasoning.click();
    await page.locator('#sm-reasoning-menu [data-effort="auto"][aria-checked="true"]').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => localStorage.getItem('web_agent_hub_model:host-0')), inheritedModel);

    const prompt = page.locator('#prompt-input');
    await prompt.fill('Synthetic normal turn');
    await page.locator('#send-btn').click();
    await page.locator('#stop-btn').waitFor();
    await prompt.fill('Synthetic queued turn');
    await page.locator('#send-btn[aria-label="排队"]').waitFor();
    const queued = page.waitForRequest((req) => req.method() === 'POST' && req.url().endsWith('/api/sessions/a/queue'));
    await page.locator('#send-btn').click();
    const queuedBody = (await queued).postDataJSON();
    assert.equal(requests.find(({ path }) => path.endsWith('/turns')).body.model, undefined);
    assert.equal(queuedBody.model, null);
    assert.equal(queuedBody.reasoningEffort, undefined);
    await page.waitForFunction(() => document.getElementById('prompt-input').value === '');

    await page.evaluate(() => window.uxFixture.openSessionRenameModal('a'));
    await page.locator('#session-rename-input').fill('Renamed while saving a preference');
    const rename = page.waitForRequest((req) => req.method() === 'PATCH' && req.postDataJSON()?.title);
    await page.locator('#session-rename-save').click();
    await rename;
    await page.locator('#session-rename-close').click();
    await model.selectOption({ value: inheritedModel });
    await page.getByRole('combobox', { name: /Provider\/legacy.*已生效/ }).waitFor();
    const renamed = page.waitForResponse((response) => response.request().postDataJSON()?.title === 'Renamed while saving a preference');
    releaseRename();
    await renamed;
    await page.waitForFunction(() => document.getElementById('chat-title').textContent === 'Renamed while saving a preference');
    assert.deepEqual(await page.evaluate(() => window.uxFixture.state.sessions.find((session) => session.sessionId === 'a').chatPreferences.model),
      { revision: 2, value: { mode: 'pinned', id: inheritedModel } });

    sessions[0].chatPreferences.model = { revision: 3, value: { mode: 'pinned', id: pendingModel } };
    await model.selectOption({ value: '' });
    await page.getByRole('combobox', { name: /Provider\/unverified.*已生效/ }).waitFor();
    assert.deepEqual(sessions[0].chatPreferences.model, { revision: 3, value: { mode: 'pinned', id: pendingModel } });
    assert.equal(sessions[1].chatPreferences, undefined);

    await page.evaluate(({ inheritedModel }) => {
      const { state, renderHosts } = window.uxFixture;
      state.hosts[0].models = [inheritedModel];
      renderHosts();
    }, { inheritedModel });
    assert.equal(await model.locator('option:checked').textContent(), `不可用 · ${pendingModel}`);
    assert.match(await model.getAttribute('title'), /当前宿主未上报该模型/);
    await page.evaluate(() => {
      const { state, renderHosts } = window.uxFixture;
      state.hosts[0].online = false;
      renderHosts();
    });
    assert.equal(await model.locator('option:checked').textContent(), `离线 · ${pendingModel}`);
    assert.match(await model.getAttribute('title'), /宿主机离线/);
  } finally {
    if (browser) await browser.close();
    await site.close();
  }
});

test('embed-only controls stay out of the main page and Escape closes the menu before dismissing embedded chat', async () => {
  const site = await serveLocalSite();
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 420, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    await page.goto(site.url);
    await page.evaluate(renderLocalState, 'idle');
    assert.equal(await page.locator('body.embed-mode').count(), 0);
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const shown = await page.locator('.embed-only').evaluateAll(nodes => nodes
        .filter(node => getComputedStyle(node).display !== 'none').map(node => node.id || node.className));
      assert.deepEqual(shown, [], `${width}px main page must hide every embed-only element`);
    }
    await page.setViewportSize({ width: 420, height: 900 });
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.src = '/?site=synthetic';
      frame.width = '390';
      frame.height = '780';
      window.embedCloses = 0;
      window.addEventListener('message', (event) => {
        if (event.source !== frame.contentWindow) return;
        if (event.data?.type === 'wah:close') window.embedCloses++;
        if (event.data?.type === 'probe:checkpoint') window.embedCheckpoint = true;
      });
      document.body.replaceChildren(frame);
    });
    const frame = page.frameLocator('iframe');
    await frame.locator('body.embed-mode').waitFor();
    const embed = page.frames().find((item) => item.url().endsWith('?site=synthetic'));
    await embed.evaluate(() => {
      window.uxFixture.embedState.site = { allowedOrigins: [location.origin] };
    });
    await embed.evaluate(renderLocalState, 'idle');
    await embed.evaluate(() => {
      const { state, renderHosts } = window.uxFixture;
      state.member.role = 'owner';
      state.sessions.find((session) => session.sessionId === state.activeSessionId).hostId = 'host-1';
      renderHosts();
    });
    for (const selector of ['#embed-open-main', '#embed-close']) {
      const control = frame.locator(selector);
      assert.ok(await control.isVisible(), `${selector} is visible in the embedded topbar`);
      // The flex parent blockifies the authored inline-flex display value.
      assert.equal(await control.evaluate(node => getComputedStyle(node).display), 'flex');
      const { width, height } = await control.boundingBox();
      assert.deepEqual([width, height], [36, 36], `${selector} keeps its embedded touch target`);
    }
    const more = frame.locator('#composer-more-btn');
    await more.click();
    assert.equal(await frame.locator('#copilot-quota-group').isVisible(), false, 'embed config omits account quota');
    assert.equal(await more.getAttribute('data-quota-state'), null);
    await frame.locator('#composer-mode-status').click();
    await page.keyboard.down('Escape');
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    assert.equal(await embed.evaluate(() => document.activeElement?.id), 'composer-more-btn');
    await embed.evaluate(() => parent.postMessage({ type: 'probe:checkpoint' }, location.origin));
    await page.waitForFunction(() => window.embedCheckpoint);
    assert.equal(await page.evaluate(() => window.embedCloses), 0);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.embedCloses > 0);
    assert.equal(await page.evaluate(() => window.embedCloses), 1, 'only Escape without a menu dismisses the drawer');
    await frame.locator('#embed-close').click();
    await page.waitForFunction(() => window.embedCloses === 2);
  } finally {
    if (browser) await browser.close();
    await site.close();
  }
});

test('composer toolbar alignment, compact mobile spacing, and no mode-icon badge (#151 #140 #143 #145)', async () => {
  const site = await serveLocalSite();
  let browser;
  try {
    browser = await launchBrowser();
    for (const width of [360, 390, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' });
      try {
        await page.goto(site.url, { waitUntil: 'domcontentloaded' });
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(() => {
          const { state, syncComposerActionButtons } = window.uxFixture;
          state.streamingTurnId = 'turn-empty-running';
          const input = document.getElementById('prompt-input');
          input.value = '';
          const model = document.getElementById('model-select');
          model.classList.remove('hidden');
          model.innerHTML = '';
          model.add(new Option('gemini-4-neon', 'gemini-4-neon'));
          document.getElementById('sm-reasoning-picker').classList.remove('hidden');
          syncComposerActionButtons();
        });
        await assertComposerBounds(page, width, { oneRow: true });

        const emptyRunning = await page.evaluate(() => {
          const bar = document.querySelector('.composer-toolbar').getBoundingClientRect();
          const attach = document.getElementById('attach-btn').getBoundingClientRect();
          const more = document.getElementById('composer-more-btn').getBoundingClientRect();
          const model = document.getElementById('model-select').getBoundingClientRect();
          const reasoning = document.getElementById('sm-reasoning-btn').getBoundingClientRect();
          const actions = document.querySelector('.composer-turn-actions').getBoundingClientRect();
          const stop = document.getElementById('stop-btn').getBoundingClientRect();
          return {
            attachToMoreGap: more.left - attach.right,
            modelWidth: model.width,
            modelToReasoningGap: reasoning.left - model.right,
            reasoningToActionsGap: actions.left - reasoning.right,
            actionsRightGap: bar.right - actions.right,
            stopVisible: stop.width > 0 && stop.height > 0,
            modelVisible: model.width > 0 && model.height > 0,
            moreSvgCount: document.querySelectorAll('#composer-more-btn svg').length,
            moreBadgeCount: document.querySelectorAll('#composer-more-btn .mode-icon').length,
          };
        });
        assert.equal(emptyRunning.stopVisible, true, `${width}px stop visible`);
        assert.equal(emptyRunning.modelVisible, true, `${width}px model visible`);
        assert.equal(emptyRunning.moreSvgCount, 1, `${width}px #140 single three-dot icon`);
        assert.equal(emptyRunning.moreBadgeCount, 0, `${width}px #140 no lightning badge`);
        assert.ok(emptyRunning.reasoningToActionsGap <= 10, `${width}px #151 no floating gap: ${JSON.stringify(emptyRunning)}`);
        assert.ok(emptyRunning.actionsRightGap <= 2, `${width}px #151 right-aligned actions: ${JSON.stringify(emptyRunning)}`);
        if (width <= 390) {
          assert.ok(emptyRunning.attachToMoreGap <= 4, `${width}px #143 compact leading icons: ${JSON.stringify(emptyRunning)}`);
          assert.ok(emptyRunning.modelWidth >= 130, `${width}px #143 wider model select: ${JSON.stringify(emptyRunning)}`);
        }

        // Hidden model select must keep turn actions right-aligned (#151)
        await page.evaluate(() => {
          document.getElementById('model-select').classList.add('hidden');
          document.getElementById('sm-reasoning-picker').classList.add('hidden');
        });
        const hiddenModelGap = await page.evaluate(() => {
          const bar = document.querySelector('.composer-toolbar').getBoundingClientRect();
          const actions = document.querySelector('.composer-turn-actions').getBoundingClientRect();
          return bar.right - actions.right;
        });
        assert.ok(hiddenModelGap <= 2, `${width}px #151 actions right-aligned when model hidden: ${hiddenModelGap}`);

        // Typed input + running (Steer + Send + Stop) stays bounded without overlap (#145)
        await page.evaluate(() => {
          const { syncComposerActionButtons } = window.uxFixture;
          document.getElementById('model-select').classList.remove('hidden');
          document.getElementById('sm-reasoning-picker').classList.remove('hidden');
          document.getElementById('prompt-input').value = '继续检查部署状态';
          syncComposerActionButtons();
        });
        await assertComposerBounds(page, width, { oneRow: width >= 1280 });
      } finally {
        await page.close();
      }
    }
  } finally {
    if (browser) await browser.close();
    await site.close();
  }
});

test('weak-network queue & session sync errors show Chinese guidance, retry button, online recovery, and danger tone (#146)', async () => {
  const site = await serveLocalSite();
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    try {
      let failQueue = true;
      let queueHits = 0;
      await page.route('**/api/sessions/chat/queue*', async (route) => {
        queueHits += 1;
        if (failQueue) {
          await route.abort('failed');
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessionId: 'chat',
            queuedTurns: [],
            queueVersion: queueHits,
            queueCollapsed: false,
            editLock: null,
          }),
        });
      });
      await page.route('**/api/sessions/chat/messages*', async (route) => {
        await route.abort('failed');
      });
      await page.route('**/api/super-master/**', async (route) => {
        await route.abort('failed');
      });

      await page.goto(site.url, { waitUntil: 'domcontentloaded' });
      await page.evaluate(renderLocalState, 'idle');

      // 1. Queue sync transient network error -> friendly Chinese + manual retry button
      await page.evaluate(() => window.uxFixture.refreshQueue('chat', { resetRetry: true }));
      const syncErr = page.locator('#queue-sync-error');
      await syncErr.waitFor({ state: 'visible' });
      const errText = await syncErr.textContent();
      assert.match(errText, /同步队列失败：网络连接异常/);
      assert.doesNotMatch(errText, /Failed to fetch/i);
      const retryBtn = page.locator('#queue-sync-retry-btn');
      await retryBtn.waitFor({ state: 'visible' });

      // 2. Manual retry clears the error immediately once network recovers
      failQueue = false;
      await retryBtn.click();
      await syncErr.waitFor({ state: 'hidden' });

      // 3. Online event auto-resyncs after a transient failure
      failQueue = true;
      await page.evaluate(() => window.uxFixture.refreshQueue('chat', { resetRetry: true }));
      await syncErr.waitFor({ state: 'visible' });
      failQueue = false;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await syncErr.waitFor({ state: 'hidden' });

      // 4. Session sync failure uses error tone (danger color) and Chinese message
      await page.evaluate(() => {
        window.uxFixture.state.member = { memberId: 'owner-1', role: 'owner' };
        return window.uxFixture.syncSuperMasterAndSessionState({ force: true });
      });
      const preview = page.locator('#turn-rail-preview');
      await preview.waitFor({ state: 'visible' });
      assert.equal(await preview.evaluate((el) => el.classList.contains('is-error')), true);
      const previewText = await preview.textContent();
      assert.match(previewText, /同步失败/);
      assert.match(previewText, /网络连接异常/);
      assert.doesNotMatch(previewText, /Failed to fetch/i);
    } finally {
      await page.close();
    }
  } finally {
    if (browser) await browser.close();
    await site.close();
  }
});

test('single chat reasoning controls: Copilot CLI and DSH support session persistence & one-turn override at 360/390/1280px; readonly watch stays unavailable', async (t) => {
  const site = await serveLocalSite();
  let browser;
  try {
    browser = await launchBrowser();
    for (const width of [360, 390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width <= 390, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        const runtimeErrors = [];
        page.on('pageerror', (err) => runtimeErrors.push(err.message));

        let savedPrefs = {};
        let simulateNextPatchConflict = false;
        const patchCalls = [];
        const turnPosts = [];

        await page.route('**/api/toolkit-catalog', (route) => route.fulfill({ json: { toolkits: [] } }));
        await page.route('**/api/realtime/negotiate**', (route) => route.fulfill({ status: 503, json: { error: 'disabled' } }));
        await page.route('**/api/sessions', async (route) => {
          if (route.request().method() === 'GET') {
            await route.fulfill({
              status: 200,
              json: {
                sessions: [
                  { sessionId: 'watch-chat', hostId: 'host-1', memberId: 'owner-1', dshSessionId: 'native-ext', title: 'Readonly Watch', agentType: 'copilot-cli', updatedAt: '2026-12-15T00:00:00Z' },
                  { sessionId: 'dsh-chat', hostId: 'host-0', memberId: 'owner-1', title: 'DSH Direct', agentType: 'dsh', updatedAt: '2026-12-15T00:00:00Z' },
                  { sessionId: 'copilot-chat', hostId: 'host-1', memberId: 'owner-1', title: 'Copilot Direct Chat', agentType: 'copilot-cli', chatPreferences: savedPrefs, updatedAt: '2026-12-15T00:00:00Z' },
                ],
              },
            });
            return;
          }
          await route.continue();
        });
        await page.route('**/api/sessions/copilot-chat', async (route) => {
          if (route.request().method() === 'PATCH') {
            const body = route.request().postDataJSON();
            patchCalls.push(body);
            if (simulateNextPatchConflict) {
              simulateNextPatchConflict = false;
              savedPrefs = {
                reasoning: { revision: 5, value: { mode: 'pinned', effort: 'xhigh' } },
              };
              await route.fulfill({
                status: 409,
                json: { code: 'CHAT_PREFERENCES_CONFLICT', error: 'Chat preferences changed.' },
              });
              return;
            }
            const edit = body.chatPreferences.reasoning;
            savedPrefs = {
              ...savedPrefs,
              reasoning: { revision: edit.expectedRevision + 1, value: edit.value },
            };
            await route.fulfill({
              status: 200,
              json: {
                session: {
                  sessionId: 'copilot-chat',
                  hostId: 'host-1',
                  memberId: 'owner-1',
                  title: 'Copilot Direct Chat',
                  agentType: 'copilot-cli',
                  chatPreferences: savedPrefs,
                },
              },
            });
            return;
          }
          await route.continue();
        });
        await page.route('**/api/sessions/*/queue**', (route) => route.fulfill({
          json: { sessionId: 'copilot-chat', queuedTurns: [], queueVersion: 1, queueCollapsed: false, editLock: null },
        }));
        await page.route('**/api/sessions/copilot-chat/turns', async (route) => {
          const body = route.request().postDataJSON();
          turnPosts.push(body);
          await route.fulfill({
            status: 202,
            json: {
              turnId: `t_direct_${turnPosts.length}`,
              message: { messageId: `m_u_${turnPosts.length}`, role: 'user', content: body.prompt, createdAt: new Date().toISOString() },
            },
          });
        });
        await page.route('**/api/sessions/*/messages**', (route) => route.fulfill({
          json: {
            messages: [
              {
                messageId: 'm_direct_footer_prompt', turnId: 't_direct_footer',
                role: 'user', content: 'Check the reply footer', createdAt: '2026-12-15T00:00:00Z',
              },
              {
                messageId: 'm_direct_a1',
                turnId: 't_direct_footer',
                role: 'assistant',
                content: '单聊已按高推理深度完成分析。',
                durationMs: 2400,
                createdAt: '2026-12-15T00:00:02.400Z',
                reasoningMeta: {
                  requestedEffort: 'high',
                  effectiveEffort: 'high',
                  replyNodeAlias: 'Direct completion node',
                },
              },
            ],
            hasMore: false,
          },
        }));

        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(() => {
          const { state, renderHosts, renderSessions, renderMessages } = window.uxFixture;
          state.member = { memberId: 'owner-1', displayName: 'Owner', role: 'owner' };
          state.hosts = [
            { hostId: 'host-0', displayName: 'DSH Desktop', adapterType: 'dsh', online: true, workspaceTree: [], models: ['deepseek/reasoner'] },
            { hostId: 'host-1', displayName: 'Copilot CLI', adapterType: 'copilot-cli', online: true, workspaceTree: [], models: ['gpt-6-luna'] },
          ];
          state.sessions = [
            { sessionId: 'watch-chat', hostId: 'host-1', memberId: 'owner-1', dshSessionId: 'native-ext', title: 'Readonly Watch', agentType: 'copilot-cli', updatedAt: '2026-12-15T00:00:00Z' },
            { sessionId: 'dsh-chat', hostId: 'host-0', memberId: 'owner-1', title: 'DSH Direct', agentType: 'dsh', updatedAt: '2026-12-15T00:00:00Z' },
            { sessionId: 'copilot-chat', hostId: 'host-1', memberId: 'owner-1', title: 'Copilot Direct Chat', agentType: 'copilot-cli', updatedAt: '2026-12-15T00:00:00Z' },
          ];
          state.activeSessionId = 'watch-chat';
          renderHosts();
          renderSessions();
          renderMessages();
        });

        const reasoning = page.locator('#sm-reasoning-btn');
        const reasoningMenu = page.locator('#sm-reasoning-menu');
        const more = page.locator('#composer-more-btn');
        const moreMenu = page.locator('#composer-more-menu');
        const quota = moreMenu.locator('#copilot-quota-group');
        assert.equal(await page.locator('#copilot-quota-picker, #copilot-quota-btn, #copilot-quota-panel').count(), 0);

        // 1) Readonly watch session stays unavailable
        assert.match(await reasoning.getAttribute('aria-label'), /不可调整/);
        await reasoning.click();
        await reasoningMenu.waitFor({ state: 'visible' });
        assert.match(await page.locator('#sm-reasoning-unavailable').textContent(), /不能调整推理深度/);
        await page.keyboard.press('Escape');

        // 2) Owned DSH direct chat IS editable (#283 parity)
        await page.evaluate(() => {
          const target = [...document.querySelectorAll('.tree-session-row')]
            .find((el) => el.textContent && el.textContent.includes('DSH Direct'));
          if (!target) throw new Error('Missing DSH Direct row in sidebar');
          target.click();
        });
        await page.getByRole('button', { name: /推理深度：模型默认 · 当前会话/ }).waitFor({ timeout: 6000 });
        await more.click();
        assert.equal(await quota.isVisible(), false, 'DSH has no Copilot quota group in the open menu');
        assert.equal(await more.getAttribute('data-quota-state'), null);
        await page.keyboard.press('Escape');

        // 3) Switch to Copilot CLI direct chat via sidebar click
        const messagesResp = page.waitForResponse((res) => res.url().includes('/api/sessions/copilot-chat/messages'));
        await page.evaluate(() => {
          const rows = [...document.querySelectorAll('.tree-session-row')];
          const target = rows.find((el) => el.textContent && el.textContent.includes('Copilot Direct Chat'));
          if (!target) throw new Error('Missing Copilot Direct Chat row in sidebar');
          target.click();
        });
        await messagesResp;
        await page.getByRole('button', { name: /推理深度：模型默认 · 当前会话/ }).waitFor({ timeout: 6000 });
        const showQuota = (remaining, { online = true, unlimited = false, age = 0, missing = false, buckets } = {}) => page.evaluate(
          ({ remaining, online, unlimited, age, missing, buckets }) => {
            const { state, renderHosts } = window.uxFixture;
            const host = state.hosts.find((h) => h.hostId === 'host-1');
            host.online = online;
            host.copilotQuota = missing ? null : {
              fetchedAt: new Date(Date.now() - age).toISOString(),
              quotaSnapshots: buckets ?? {
                premium_interactions: {
                  remainingPercentage: remaining, isUnlimitedEntitlement: unlimited,
                  usedRequests: 80, entitlementRequests: 100, resetDate: '2027-01-01T00:00:00.000Z',
                },
                chat: unlimited ? { isUnlimitedEntitlement: true } : { remainingPercentage: 70 },
              },
            };
            renderHosts();
          }, { remaining, online, unlimited, age, missing, buckets },
        );
        for (const [remaining, options, status, arc, details] of [
          [21, {}, 'normal', 79, /剩余 21%/],
          [20, {}, 'warning', 80, /剩余 20%/],
          [5, {}, 'critical', 95, /剩余 5%/],
          [100, { unlimited: true }, 'unlimited', 100, /不限量/],
          [90, { missing: true }, 'unknown', 0, /暂无配额数据/],
          [90, { online: false }, 'offline', 0, /宿主离线/],
          [90, { age: 660_000 }, 'stale', 0, /配额数据已过期/],
          [null, { buckets: { completions: { remainingPercentage: 12 } } }, 'warning', 88, /Completions .*12%/],
          [null, { buckets: { premium_interactions: { isUnlimitedEntitlement: true }, chat: { remainingPercentage: 4 } } },
            'critical', 96, /Chat .*4%/],
          [null, { buckets: { premium_interactions: { entitlementRequests: 10 }, completions: { isUnlimitedEntitlement: true } } },
            'unlimited', 100, /Completions .*不限量/],
        ]) {
          await showQuota(remaining, options);
          const severity = status === 'warning' || status === 'critical' ? status : null;
          assert.equal(await more.getAttribute('data-quota-state'), severity);
          const label = await more.getAttribute('aria-label');
          assert.equal(await more.getAttribute('title'), label);
          assert.match(label, /执行模式：Autopilot/);
          assert.equal(await more.getAttribute('data-mode'), 'autopilot');
          if (severity) assert.match(label, severity === 'warning' ? /Copilot 配额：接近限额/ : /Copilot 配额：即将用尽/);
          else assert.doesNotMatch(label, /Copilot 配额/);
          assert.equal(await more.evaluate((button) => getComputedStyle(button, '::after').content !== 'none'), Boolean(severity));
          await more.click();
          assert.equal(await quota.getAttribute('data-quota-state'), status, `at ${width}px`);
          assert.equal(await quota.locator('.copilot-quota-arc').getAttribute('stroke-dasharray'), `${arc} 100`);
          assert.match(await quota.locator('.copilot-quota-details').textContent(), details);
          await page.keyboard.press('Escape');
        }
        await showQuota(20);
        await more.focus();
        await page.keyboard.press('ArrowDown');
        await quota.waitFor({ state: 'visible' });
        assert.equal(await more.getAttribute('aria-expanded'), 'true');
        assert.ok(await moreMenu.getByRole('group', { name: 'Copilot 配额 · 宿主默认账号' }).isVisible());
        const ring = await quota.locator('svg').boundingBox();
        assert.deepEqual([ring.width, ring.height], [15, 15]);
        const focused = page.locator(':focus');
        assert.equal(await focused.getAttribute('id'), 'mcp-settings-btn');
        await page.keyboard.press('ArrowDown');
        assert.equal(await focused.getAttribute('id'), 'folder-btn');
        await page.keyboard.press('End');
        assert.equal(await focused.getAttribute('data-mode'), 'readonly');
        await page.keyboard.press('ArrowDown');
        assert.equal(await focused.getAttribute('id'), 'mcp-settings-btn');
        await page.keyboard.press('ArrowUp');
        assert.equal(await focused.getAttribute('data-mode'), 'readonly');
        await page.keyboard.press('Home');
        assert.equal(await focused.getAttribute('id'), 'mcp-settings-btn');
        await page.keyboard.press('End');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Enter');
        assert.equal(await more.getAttribute('data-mode'), 'hitl');
        assert.match(await more.getAttribute('aria-label'), /改前确认.*Copilot 配额：接近限额.*已用 80%/);
        await more.click();
        const details = quota.locator('.copilot-quota-details');
        assert.match(await details.textContent(), /20%.*80\s*\/\s*100.*剩余 20.*重置.*Chat.*70%.*更新/);
        const completeTurn = (offset, payload) => page.evaluate(({ offset, payload }) => {
          window.uxFixture.handleHubEvent({
            type: 'turn.done', sessionId: 'copilot-chat', hostId: 'host-1', turnId: `quota-turn-${offset}`,
            ts: Date.UTC(2026, 11, 17) + offset, payload: { length: 0, ...payload },
          });
        }, { offset, payload });
        const attested = /当前会话上下文 · 25 \/ 100 tokens.*输入 \/ 输出 12 \/ 0 tokens/;
        await completeTurn(0, { copilotUsage: { currentTokens: 25, tokenLimit: 100, inputTokens: 12, outputTokens: 0 } });
        assert.match(await details.textContent(), attested);
        await completeTurn(2, {});
        assert.match(await details.textContent(), attested, 'older workers can omit usage');
        await completeTurn(3, { copilotUsage: { currentTokens: -1, tokenLimit: '103', inputTokens: 1.5 } });
        assert.match(await details.textContent(), attested, 'bad values do not erase or advance the sample');
        await completeTurn(1, { copilotUsage: { currentTokens: 26, tokenLimit: 100, inputTokens: 0, outputTokens: 1 } });
        assert.match(await details.textContent(), /当前会话上下文 · 26 \/ 100 tokens.*输入 \/ 输出 0 \/ 1 tokens/);
        const menuBox = await moreMenu.boundingBox();
        assert.ok(menuBox && menuBox.x >= 0 && menuBox.x + menuBox.width <= width + 1, `quota menu fits ${width}px`);
        assert.ok(await moreMenu.evaluate((menu) => menu.scrollWidth === menu.clientWidth), 'quota details do not scroll horizontally');
        await page.keyboard.press('Escape');
        assert.equal(await moreMenu.isVisible(), false);
        assert.equal(await focused.getAttribute('id'), 'composer-more-btn');
        await page.evaluate(() => {
          const host = window.uxFixture.state.hosts.find((h) => h.hostId === 'host-1');
          host.copilotQuota.fetchedAt = new Date(Date.now() - 660_000).toISOString();
        });
        await page.keyboard.press('ArrowUp');
        assert.equal(await focused.getAttribute('data-mode'), 'readonly');
        assert.match(await details.textContent(), /配额数据已过期/, 'opening refreshes an aged quota snapshot without a host render');
        assert.equal(await more.getAttribute('data-quota-state'), null);
        await page.locator('#prompt-input').focus();
        assert.equal(await moreMenu.isVisible(), false, 'focusout closes the menu');
        await more.click();
        await reasoning.click();
        assert.equal(await moreMenu.isVisible(), false);
        assert.equal(await reasoningMenu.isVisible(), true);
        await page.keyboard.press('Escape');
        await showQuota(5);
        await more.click();
        await page.evaluate(() => {
          const { state, renderHosts } = window.uxFixture;
          state.member.role = 'member';
          renderHosts();
        });
        assert.equal(await moreMenu.isVisible(), true);
        assert.equal(await quota.isVisible(), false, 'non-owner cannot see Copilot quota in the open menu');
        assert.equal(await details.textContent(), '');
        assert.equal(await more.getAttribute('data-quota-state'), null);
        assert.match(await more.getAttribute('aria-label'), /^更多 · 执行模式：改前确认$/);
        await page.evaluate(() => {
          const { state, renderHosts } = window.uxFixture;
          state.member.role = 'owner';
          renderHosts();
        });
        await page.keyboard.press('Escape');
        await assertComposerBounds(page, width, { oneRow: true });

        const footer = page.locator('.reply-provenance');
        const directFields = ['模型：未知', '推理：未知', '耗时：2s', '节点：Direct completion node'];
        await assertReplyFooter(footer, directFields, width);
        const row = page.locator('[data-message-id="m_direct_a1"] .msg-actions');
        const labels = (actions, visible = '') => actions.locator(`button${visible} .msg-action-label`).allTextContents();
        const primary = ['复制', '引用'];
        const secondary = ['跨会话引用', '转为派单', '复制本轮'];
        const menuLabels = ['跨会话引用', '转为派单', '复制本轮对话'];
        assert.deepEqual(await labels(row), [...primary, ...secondary]);
        const userActions = page.locator('[data-message-id="m_direct_footer_prompt"] .msg-actions');
        assert.deepEqual((await labels(userActions)).slice(0, 2), primary);
        const overflow = row.locator('.msg-action-more');
        const verifyOverflow = async (collapsed) => {
          if (width <= 390) await overflow.tap();
          else await overflow.click();
          const titles = page.locator('.msg-action-sheet-item-title, .msg-more-popover-title');
          await titles.first().waitFor();
          if (width <= 390) await page.evaluate(() => window.uxFixture.renderMessages());
          assert.deepEqual(await titles.allTextContents(), collapsed);
          const diagnostic = page.locator('.reply-provenance-details');
          assert.match(await diagnostic.textContent(), /节点：Direct completion node.*请求推理档位：高/s);
          return diagnostic;
        };
        if (width <= 390) {
          await page.evaluate(() => {
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
              writeText: async (text) => { window.copiedReplyTurn = text; },
            } });
          });
          const diagnostic = await verifyOverflow(menuLabels);
          await page.getByRole('dialog', { name: '消息操作菜单' }).getByRole('button', { name: /^复制本轮对话/ }).tap();
          await diagnostic.waitFor({ state: 'detached' });
          assert.match(await page.evaluate(() => window.copiedReplyTurn), /Check the reply footer.*单聊已按高推理深度完成分析/s);
        } else {
          assert.equal(await overflow.isVisible(), false, 'All actions fit in the wide pane');
          for (const n of [4, 3, 2]) {
            await row.evaluate((bar, count) => {
              const core = [...bar.querySelectorAll('button:not(.msg-action-more)')].slice(0, count);
              const more = bar.querySelector('.msg-action-more');
              const gap = parseFloat(getComputedStyle(bar).columnGap);
              const needed = [...core, more].reduce((sum, button) => sum + button.getBoundingClientRect().width + gap,
                bar.querySelector('.reply-provenance').scrollWidth);
              bar.parentElement.style.width = `${Math.ceil(needed) + 2}px`;
            }, n);
            await overflow.waitFor();
            await footer.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            assert.deepEqual(await labels(row, ':not(.is-overflowed)'), [...primary, ...secondary].slice(0, n));
            await assertReplyFooter(footer, directFields, width);
            const diagnostic = await verifyOverflow(menuLabels.slice(n - primary.length));
            await page.keyboard.press('Escape');
            await diagnostic.waitFor({ state: 'detached' });
          }
          await row.evaluate((bar) => { bar.parentElement.style.width = ''; });
          await overflow.waitFor({ state: 'hidden' });
          assert.deepEqual(await labels(row, ':not(.is-overflowed)'), [...primary, ...secondary]);
        }

        // The direct menu adds the shared reset action but still excludes adaptive.
        await reasoning.click();
        await reasoningMenu.waitFor({ state: 'visible' });
        assert.equal(await reasoningMenu.locator('[data-effort="adaptive"]').isVisible(), false);
        await assertMenuTypography(reasoningMenu, width, 7);

        // 4) Persistent selection calls PATCH /api/sessions/copilot-chat with chatPreferences.reasoning
        const firstPatch = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().endsWith('/api/sessions/copilot-chat'));
        await reasoningMenu.locator('[data-effort="high"]').click();
        await firstPatch;
        await page.getByRole('button', { name: /推理深度：高 · 当前会话/ }).waitFor({ timeout: 5000 });
        assert.deepEqual(patchCalls[0], {
          chatPreferences: {
            reasoning: {
              expectedRevision: 0,
              value: { mode: 'pinned', effort: 'high' },
            },
          },
        });

        // 5) One-turn override sends reasoningEffort='low' once and resets to session-pinned 'high'
        await reasoning.click();
        await page.locator('#sm-reasoning-once-toggle').click();
        await reasoningMenu.locator('[data-effort="low"]').click();
        await page.getByRole('button', { name: /推理深度：低 · 仅本轮/ }).waitFor({ timeout: 5000 });

        await page.locator('#prompt-input').fill('Single chat one-turn override test');
        const turnResp = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/api/sessions/copilot-chat/turns'));
        await page.locator('#send-btn').click();
        await turnResp;
        await page.getByRole('button', { name: /推理深度：高 · 当前会话/ }).waitFor({ timeout: 5000 });
        assert.equal(turnPosts.at(-1)?.reasoningEffort, 'low');

        // 6) Next persistent edit uses incremented expectedRevision=1
        const secondPatch = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().endsWith('/api/sessions/copilot-chat'));
        await reasoning.click();
        await reasoningMenu.locator('[data-effort="auto"]').click();
        await secondPatch;
        await page.getByRole('button', { name: /推理深度：模型默认 · 当前会话/ }).waitFor({ timeout: 5000 });
        assert.deepEqual(patchCalls[1], {
          chatPreferences: {
            reasoning: {
              expectedRevision: 1,
              value: { mode: 'model-default' },
            },
          },
        });

        // 7) 409 conflict awaits loadSessions(), updates picker to refreshed server state (xhigh / rev 5), and retry uses rev 5
        simulateNextPatchConflict = true;
        const conflictPatch = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.status() === 409);
        const sessionsRefresh = page.waitForResponse((res) => res.request().method() === 'GET' && res.url().endsWith('/api/sessions'));
        await reasoning.click();
        await reasoningMenu.locator('[data-effort="medium"]').click();
        await conflictPatch;
        await sessionsRefresh;
        await page.getByRole('button', { name: /推理深度：极高 · 当前会话/ }).waitFor({ timeout: 5000 });

        const retryPatch = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.status() === 200);
        await reasoning.click();
        await reasoningMenu.locator('[data-effort="medium"]').click();
        await retryPatch;
        await page.getByRole('button', { name: /推理深度：中 · 当前会话/ }).waitFor({ timeout: 5000 });
        assert.deepEqual(patchCalls.at(-1), {
          chatPreferences: {
            reasoning: {
              expectedRevision: 5,
              value: { mode: 'pinned', effort: 'medium' },
            },
          },
        });
        assert.deepEqual(runtimeErrors, []);
      } finally {
        await context.close();
      }
    }
  } finally {
    if (browser) await browser.close();
    await site.close();
  }
});

test('Project Lead reasoning saves a session preference and sends a one-turn override on Copilot CLI and DSH', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const [width, adapterType] of [[360, 'copilot-cli'], [390, 'dsh'], [1280, 'copilot-cli'], [1280, 'dsh']]) {
    await t.test(`${adapterType} at ${width}px`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width <= 390, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        const errors = [];
        page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
        page.on('pageerror', (err) => errors.push(err.message));
        page.on('requestfailed', (req) => errors.push(`${req.url()}: ${req.failure()?.errorText}`));
        page.on('response', (res) => { if (res.status() >= 400) errors.push(`${res.status()} ${res.url()}`); });
        const lead = { sessionRole: 'project_coordinator', hostId: 'lead-host', memberId: 'probe', projectId: 'proj_lead' };
        const blocked = [
          ['unsupported', { hostId: 'legacy-host' }],
          ['archived', { archivedAt: '2026-12-15T00:00:00Z' }],
          ['readonly', { hostId: 'watch-host', dshSessionId: 'native' }],
          ['verifier', { isSuperMaster: true, sessionRole: 'super_master_verifier' }],
          ['triage', { isSuperMaster: true, sessionRole: 'super_master_lead_triage' }],
          ['work-order', { workOrderId: 'wo_lead' }],
        ];
        const sessions = [['lead', { title: 'Project Lead' }], ...blocked]
          .map(([sessionId, fields]) => ({ ...lead, sessionId, title: sessionId, ...fields }));
        await page.route('**/api/**', (route) => route.fulfill({ json: {
          mode: 'poll', messages: [], queuedTurns: [], queueVersion: 1, queueCollapsed: false,
        } }));
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(({ sessions, adapterType }) => {
          const { state } = window.uxFixture;
          state.hosts.push(
            { hostId: 'lead-host', displayName: adapterType, adapterType, online: true },
            { hostId: 'legacy-host', adapterType: 'custom-legacy', online: true },
            { hostId: 'watch-host', adapterType: 'copilot-cli', online: true, workspaceTree: [{ sessions: [{ sessionId: 'native' }] }] },
          );
          state.sessions = sessions;
        }, { sessions, adapterType });

        const select = (id) => page.evaluate((id) => window.uxFixture.selectSession(id), id);
        const picker = page.locator('#sm-reasoning-btn');
        const options = page.locator('#sm-reasoning-options');
        const unavailable = page.locator('#sm-reasoning-unavailable');
        await select('lead');
        assert.match(await picker.getAttribute('aria-label'), /模型默认 · 当前会话/);
        await picker.click();
        await options.waitFor({ state: 'visible' });
        assert.equal(await unavailable.isVisible(), false);
        await assertMenuTypography(page.locator('#sm-reasoning-menu'), width, 8);
        if (process.env.COMPOSER_SCREENSHOT_DIR) {
          await page.screenshot({ path: path.join(process.env.COMPOSER_SCREENSHOT_DIR, `project-lead-${adapterType}-${width}.png`) });
        }

        await page.route('**/api/sessions/lead', (route) => route.fulfill({ json: {
          session: { ...sessions[0], chatPreferences: { reasoning: { revision: 1, value: { mode: 'adaptive' } } } },
        } }));
        const saved = page.waitForRequest((req) => req.method() === 'PATCH' && req.url().endsWith('/api/sessions/lead'));
        await options.locator('[data-effort="adaptive"]').click();
        assert.deepEqual((await saved).postDataJSON().chatPreferences, {
          reasoning: { expectedRevision: 0, value: { mode: 'adaptive' } },
        });
        const adaptive = page.getByRole('button', { name: /推理深度：动态 · 当前会话/ });
        await adaptive.click();
        await page.locator('#sm-reasoning-once-toggle').click();
        await options.locator('[data-effort="low"]').click();
        await page.getByRole('button', { name: /推理深度：低 · 仅本轮/ }).waitFor();
        await page.route('**/api/sessions/lead/turns', (route) => route.fulfill({ status: 202, json: { turnId: 't_lead' } }));
        await page.locator('#prompt-input').fill('Review the project status');
        const submitted = page.waitForRequest((req) => req.method() === 'POST' && req.url().endsWith('/api/sessions/lead/turns'));
        await page.locator('#send-btn').click();
        assert.equal((await submitted).postDataJSON().reasoningEffort, 'low');
        await adaptive.waitFor();

        for (const [id] of blocked) {
          await select(id);
          assert.match(await picker.getAttribute('aria-label'), /不可调整/, id);
          assert.match(await options.getAttribute('class'), /\bhidden\b/, id);
          if (await picker.isVisible()) {
            await picker.click();
            await unavailable.waitFor({ state: 'visible' });
          }
        }
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });
  }
  assert.deepEqual(site.unexpected, []);
});

test('Copilot quota tracks session backfill, epoch changes, archive, deletion, first-turn rollback and logout', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const original = { sessionId: 'quota-chat', hostId: 'host-1', title: 'Quota chat', agentType: 'copilot-cli', runnerEpoch: 1 };
  const fresh = { ...original, sessionId: 'quota-fresh' };
  let current = original;
  const { promise: pendingFailure, resolve: failTurn } = Promise.withResolvers();
  t.after(failTurn);
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/pubsub/negotiate') return route.fulfill({ json: { mode: 'poll' } });
    if (pathname === '/api/sessions') {
      const json = route.request().method() === 'POST' ? { session: fresh } : { sessions: [current] };
      return route.fulfill({ json });
    }
    if (pathname.endsWith('/messages')) {
      return route.fulfill({ json: { session: pathname.includes(fresh.sessionId) ? fresh : current, messages: [] } });
    }
    if (pathname === `/api/sessions/${fresh.sessionId}/turns`) {
      await pendingFailure;
      return route.fulfill({ status: 409, json: { error: 'First turn rejected' } });
    }
    return route.fulfill({ json: { queuedTurns: [], queueVersion: 1 } });
  });
  await page.goto(site.url);
  await page.evaluate(renderLocalState, 'idle');
  await page.evaluate(({ sessionId, hostId }) => {
    const { state, renderHosts, renderMessages } = window.uxFixture;
    state.member.role = 'owner';
    const host = state.hosts.find((entry) => entry.hostId === hostId);
    host.copilotQuota = { fetchedAt: new Date().toISOString(), quotaSnapshots: { chat: { remainingPercentage: 78 } } };
    Object.assign(state, { sessions: [], messages: [], activeSessionId: sessionId, selectedHostId: hostId });
    window.confirm = () => true;
    window.alert = () => {};
    renderHosts();
    renderMessages();
  }, original);

  const more = page.locator('#composer-more-btn');
  const quota = page.locator('#composer-more-menu #copilot-quota-group');
  const details = quota.locator('.copilot-quota-details');
  const openQuota = async () => {
    if (await more.getAttribute('aria-expanded') === 'false') await more.click();
    assert.equal(await quota.isVisible(), true);
  };
  const assertHidden = async () => {
    assert.equal(await quota.getAttribute('data-quota-state'), null);
    assert.equal(await quota.isVisible(), false);
    assert.equal(await details.textContent(), '');
    assert.equal(await more.getAttribute('data-quota-state'), null);
  };
  const refresh = () => page.evaluate(() => window.uxFixture.refreshSessionsStatus());
  await more.click();
  await assertHidden();
  await page.evaluate((id) => window.uxFixture.loadMessages(id), original.sessionId);
  assert.equal(await quota.isVisible(), true, 'message backfill reveals the group in the open menu');
  await openQuota();
  await page.evaluate(({ sessionId, hostId }) => window.uxFixture.handleHubEvent({
    type: 'turn.done', sessionId, hostId, turnId: 'quota-old-epoch', ts: Date.now(),
    payload: { length: 0, copilotUsage: { currentTokens: 25, tokenLimit: 100 } },
  }), original);
  assert.match(await details.textContent(), /25 \/ 100 tokens/);
  current = { ...current, runnerEpoch: 2 };
  await refresh();
  assert.equal(await quota.isVisible(), true);
  assert.doesNotMatch(await details.textContent(), /25 \/ 100 tokens/);
  current = { ...current, archivedAt: '2026-12-17T00:00:00Z' };
  await refresh();
  await assertHidden();
  current = { ...original, runnerEpoch: 2 };
  await refresh();
  await openQuota();
  await page.evaluate((id) => window.uxFixture.deleteWebSession(id), original.sessionId);
  await assertHidden();

  await page.locator('#prompt-input').fill('First turn');
  const sending = page.waitForRequest(`**/api/sessions/${fresh.sessionId}/turns`);
  await page.locator('#send-btn').click();
  await sending;
  await openQuota();
  failTurn();
  await page.waitForFunction(() => !window.uxFixture.state.sendingTurn);
  await assertHidden();

  await page.evaluate((session) => {
    const { state, renderHosts } = window.uxFixture;
    Object.assign(state, { sessions: [session], activeSessionId: session.sessionId, selectedHostId: session.hostId });
    renderHosts();
  }, original);
  await openQuota();
  // Bypass the outside-click dismiss handler so this exercises logout cleanup.
  await page.locator('#logout-btn').evaluate((button) => button.dispatchEvent(new MouseEvent('click')));
  await page.waitForFunction(() => !window.uxFixture.state.member);
  await assertHidden();
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
});

