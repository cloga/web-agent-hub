import assert from 'node:assert/strict';
import test from 'node:test';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

test('Agent Dashboard opens on demand and fits all three themes', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const width of [1440, 390, 360]) {
    for (const theme of ['business', 'tech', 'playful']) {
      await t.test(`${width}px ${theme}`, async () => {
        const context = await browser.newContext({
          viewport: { width, height: 900 }, isMobile: width < 768, hasTouch: width < 768, serviceWorkers: 'block',
        });
        try {
          const page = await context.newPage();
          let requests = 0;
          let status = 200;
          await page.route('**/api/agent-dashboard', (route) => {
            assert.equal(route.request().method(), 'GET');
            requests++;
            return route.fulfill({ status, json: status === 200 ? fixture() : { ok: false } });
          });
          await page.route('**/api/super-master/work-orders?*', (route) => route.fulfill({
            json: { workOrders: [], offset: 0, total: 0, hasMore: false },
          }));
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.locator('html').evaluate((html, name) => { html.dataset.theme = name; }, theme);
          assert.equal(requests, 0);
          if (width < 768) await page.locator('#menu-btn').click();
          await page.locator('#agent-dashboard-btn').click({ timeout: 2500 });
          const dashboard = page.getByRole('dialog', { name: 'Agent 看板' });
          await dashboard.getByText('独立审校中').waitFor();
          assert.equal(requests, 1);
          assert.equal(await dashboard.getByRole('link', { name: 'PR #42 ↗' }).getAttribute('href'),
            'https://github.com/org/repo/pull/42');
          assert.equal(await dashboard.getByText('负载未知').count(), 2);
          await dashboard.getByText('排队中 (1)', { exact: true }).click();
          assert.ok(await dashboard.getByText('等待前置工单').isVisible());
          await dashboard.getByText('近 24h 已完成 (1)', { exact: true }).click();
          assert.ok(await dashboard.getByText('Earlier delivery').isVisible());
          const layout = await dashboard.evaluate((el) => ({
            fits: document.documentElement.scrollWidth <= innerWidth
              && [...el.querySelectorAll('.agent-dashboard-card, .agent-dashboard-tabs, .agent-dashboard-actions')]
                .every((node) => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= innerWidth + 1),
            columns: getComputedStyle(el.querySelector('.agent-dashboard-grid')).gridTemplateColumns.split(' ').length,
          }));
          assert.ok(layout.fits);
          assert.equal(layout.columns, width < 768 ? 1 : 3);
          await dashboard.getByRole('tab', { name: '空闲' }).focus();
          await page.keyboard.press('ArrowRight');
          assert.equal(await dashboard.getByRole('tab', { name: '离线' }).getAttribute('aria-selected'), 'true');
          assert.equal(await dashboard.locator('.agent-dashboard-card').count(), 1);
          await dashboard.getByRole('tab', { name: '全部' }).click();
          if (theme === 'business') {
            status = 500;
            await dashboard.getByRole('button', { name: '刷新', exact: true }).click();
            await dashboard.getByText(/截至 .* · 刷新失败/).waitFor();
            assert.ok(await dashboard.getByText('独立审校中').isVisible());
            status = 403;
            await dashboard.getByRole('button', { name: '重试' }).click();
            await dashboard.getByText(/无权查看/).waitFor();
            assert.equal(await dashboard.locator('.agent-dashboard-card').count(), 0);
            assert.equal(await dashboard.locator('#agent-dashboard-fleet').innerText(), '');
          } else if (theme === 'tech') {
            status = 401;
            await dashboard.getByRole('button', { name: '刷新', exact: true }).click();
            await dashboard.getByText(/登录已失效/).waitFor();
            assert.equal(await dashboard.locator('.agent-dashboard-card').count(), 0);
          }
          await dashboard.getByRole('button', { name: '任务看板' }).click();
          assert.equal(await dashboard.isVisible(), false);
          await page.locator('#sm-ledger-agent-dashboard-btn').click();
          assert.ok(await dashboard.isVisible());
          await page.keyboard.press('Escape');
          assert.ok(await page.locator('#sm-ledger-modal').isHidden());
          assert.ok(await dashboard.isHidden());
        } finally {
          await context.close();
        }
      });
    }
  }
});

test('live clock, gated polling, and both jump actions use the current dashboard task', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  t.after(() => context.close());
  const page = await context.newPage();
  const now = new Date();
  await page.clock.install({ time: now });
  let requests = 0;
  const data = fixture(now.getTime());
  data.agents[0].activeWork[0].execSessionId = 'exec-a';
  await page.route('**/api/agent-dashboard', (route) => {
    requests++;
    return route.fulfill({ json: data });
  });
  await page.route('**/api/super-master/work-orders?*', (route) => route.fulfill({
    json: { workOrders: [{ workOrderId: 'wo42', roomId: 'room-a', title: 'Independent review', bucket: 'in_flight',
      status: 'running' }], offset: 0, total: 1, hasMore: false },
  }));
  await page.route('**/api/sessions/exec-a/messages?*', (route) => route.fulfill({ json: { messages: [], hasMore: false } }));
  await page.goto(site.url);
  await page.evaluate(renderLocalState, 'idle');
  await page.locator('#agent-dashboard-btn').click();
  const dashboard = page.getByRole('dialog', { name: 'Agent 看板' });
  const elapsed = dashboard.getByText(/^本轮耗时/);
  await elapsed.waitFor();
  const first = await elapsed.innerText();
  await page.clock.runFor(1_100);
  assert.notEqual(await elapsed.innerText(), first);
  const auto = dashboard.getByRole('checkbox', { name: '自动刷新 15s' });
  await auto.uncheck();
  await page.clock.fastForward(30_000);
  assert.equal(requests, 1);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await auto.check();
  await page.clock.fastForward(60_000);
  assert.equal(requests, 1);
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(100);
  await dashboard.getByRole('button', { name: '刷新', exact: true }).waitFor();
  assert.equal(requests, 2);
  await dashboard.getByRole('button', { name: '查看台账' }).click();
  const ledger = page.locator('#sm-ledger-modal');
  await ledger.locator('[data-ledger-wo-id="wo42"].is-focus-highlight').waitFor();
  await ledger.getByRole('button', { name: 'Agent 看板' }).click();
  const sessionRequest = page.waitForRequest('**/api/sessions/exec-a/messages?*');
  await dashboard.getByRole('button', { name: '打开会话' }).click();
  await sessionRequest;
  assert.ok(await dashboard.isHidden());
  const closedAt = requests;
  await page.clock.fastForward(60_000);
  assert.equal(requests, closedAt);
});

function fixture(now = Date.now()) {
  return {
    ok: true, generatedAt: new Date(now).toISOString(),
    summary: { totalAgents: 3, onlineCount: 2, workingCount: 1, idleCount: 1, offlineCount: 1,
      runningWorkOrdersCount: 0, verifyingCount: 1, queuedWorkOrdersCount: 1, needsDecisionCount: 0 },
    agents: [
      { hostId: 'a', displayName: 'Copilot reviewing', adapterType: 'copilot-cli', online: true, busy: true,
        version: '0.2.120', updateAvailable: true, pushHealthSummary: 'ok', activeTurnsCount: 2, queuedTurnsCount: 1,
        load: { cpuPct: 42, memPct: 0, fresh: true }, otherActiveTurnsCount: 1,
        activeWork: [{ workOrderId: 'wo42', title: 'Independent review', stageLabel: '独立审校中', repo: 'org/repo',
          prNumber: 42, prUrl: 'https://github.com/org/repo/pull/42', currentRunStartedAt: new Date(now - 70_000).toISOString() }],
        queuedWork: [{ title: 'Queued delivery', waitReason: '等待前置工单' }],
        recentCompleted: [{ title: 'Earlier delivery', outcome: 'verified', completedAt: new Date().toISOString() }] },
      { hostId: 'b', displayName: 'DSH idle', adapterType: 'dsh', online: true, busy: false, load: { fresh: false } },
      { hostId: 'c', displayName: 'Offline', online: false, busy: false },
    ],
  };
}
