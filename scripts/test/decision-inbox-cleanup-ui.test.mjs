import assert from 'node:assert/strict';
import test from 'node:test';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

test('Issue ledger links an order, finds two sources and shows independent evidence at 1280 and 375px', async () => {
  const site = await serveLocalSite();
  try {
    const browser = await launchBrowser();
    try {
      for (const width of [1280, 375]) {
        const context = await browser.newContext({
          viewport: { width, height: 900 }, isMobile: width < 768, hasTouch: width < 768, serviceWorkers: 'block',
        });
        try {
          const page = await context.newPage();
          const repo = 'fixture/project';
          const issue = { key: `${repo}#98`, state: 'closed', url: `https://github.com/${repo}/issues/98`,
            priority: { status: 'P1', source: 'github_issue_labels' } };
          const workOrders = [
            { roomId: 'sm', workOrderId: 'order-a', title: 'Synthetic setup', ownerKind: 'super_master', status: 'completed',
              bucket: 'completed_digest', execution: { status: 'completed' }, acceptance: { status: 'verified' }, prNumbers: [11] },
            { roomId: 'team', workOrderId: 'order-b', title: 'Synthetic fix', ownerKind: 'room', status: 'blocked',
              bucket: 'needs_decision', execution: { status: 'blocked' }, acceptance: { status: 'unknown' }, prNumbers: [12] },
          ];
          const pullRequests = [11, 12].map((number) => ({
            number, url: `https://github.com/${repo}/pull/${number}`,
            ci: { status: 'passed' }, merge: { status: 'merged' },
            deployments: { status: 'recorded', records: [{
              id: number + 20, status: number === 11 ? 'pending' : 'success', environment: 'production',
              url: `https://api.github.com/repos/${repo}/deployments/${number + 20}/statuses`,
            }] },
          }));
          let saved = false;
          let patrolUnavailable = false;
          await page.route(url => url.pathname === '/api/super-master/work-orders/pr-governance', route => {
            assert.equal(route.request().method(), 'GET');
            if (!new URL(route.request().url()).searchParams.get('repo')) return route.fulfill({ json: { repositories: [repo] } });
            const health = { status: patrolUnavailable ? 'permission' : 'complete', lastAttemptAt: Date.now(),
              lastCompleteAt: Date.now(), nextCheckAt: Date.now() + 900000 };
            const pulls = patrolUnavailable ? [] : [{ number: 44, draft: true, flags: ['verify_link'], gateStatus: 'draft' }];
            return route.fulfill({ json: { repo, health, pulls, page: 1, total: pulls.length, openTotal: patrolUnavailable ? undefined : 1 } });
          });
          await page.route('**/api/super-master/work-orders?*', (route) => route.fulfill({
            json: { offset: 0, total: workOrders.length, hasMore: false, workOrders },
          }));
          await page.route('**/api/super-master/work-orders/sm/order-a/github-issue', async (route) => {
            if (route.request().method() === 'PUT') {
              assert.deepEqual(route.request().postDataJSON(), { issue: 'Fixture/Project#00098', prNumbers: [11] });
              saved = true;
            }
            await route.fulfill({ json: { repo, link: saved ? { issue, prNumbers: [11] } : null, workOrder: workOrders[0] } });
          });
          await page.route('**/api/super-master/work-orders/github-issue?*', (route) => {
            assert.equal(new URL(route.request().url()).searchParams.get('issue'), issue.key);
            return route.fulfill({ json: { issue, workOrders, pullRequests } });
          });
          let legacyRoomRequests = 0;
          await page.route('**/api/sessions/team/**', (route) => { legacyRoomRequests++; return route.abort(); });
          await page.route((url) => url.pathname === '/api/super-master/work-orders/team/order-b/github-issue', async (route) => {
            assert.equal(route.request().method(), 'GET');
            if (new URL(route.request().url()).searchParams.get('view') === 'source') {
              return route.fulfill({ json: { workOrder: workOrders[1] } });
            }
            await route.fulfill({ json: { repo, link: { issue, prNumbers: [12] }, workOrder: workOrders[1] } });
          });
          const openLedger = async () => {
            await page.evaluate(renderLocalState, 'idle');
            await page.locator('#sm-ledger-btn').evaluate((button) => button.classList.remove('hidden'));
            await page.locator('#sm-ledger-btn').click();
          };
          await page.goto(site.url);
          await openLedger();
          await page.locator('#inbox-tab-completed_digest').getByText('1', { exact: true }).click({ timeout: 5000 });
          await page.locator('[data-ledger-wo-id="order-a"]').getByRole('button', { name: 'GitHub Issue' }).click({ timeout: 4000 });
          const panel = page.locator('#sm-ledger-issue-panel');
          await panel.getByLabel('Issue 编号').fill('Fixture/Project#00098');
          await panel.getByLabel('关联 PR（可选）').fill('11');
          await panel.getByRole('button', { name: '保存关联' }).click();
          assert.equal(await panel.getByRole('link', { name: issue.key }).getAttribute('href'), issue.url);
          await panel.getByRole('button', { name: '反查此 Issue' }).click();
          await panel.getByText('Synthetic fix', { exact: true }).waitFor();
          const text = await panel.innerText();
          for (const expected of ['P1', 'Issue 已关闭', '执行：受阻', '验收：已验收', '验收：未知',
            'CI：通过', '合并：已合并', '待部署', '部署成功']) assert.ok(text.includes(expected), expected);
          assert.equal(await panel.getByRole('button', { name: '打开来源工单' }).count(), 2);
          assert.equal(await panel.locator('a[href$="/statuses"]').count(), 2);
          assert.ok(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth
            && document.documentElement.scrollWidth <= innerWidth));
          await page.reload();
          await openLedger();
          await page.getByLabel('按 GitHub Issue 反查').fill(issue.key);
          await page.getByRole('button', { name: '反查', exact: true }).click();
          await panel.getByText('Synthetic setup', { exact: true }).waitFor();
          assert.equal(saved, true);
          await panel.locator('article').filter({ hasText: 'Synthetic fix' }).getByRole('button', { name: '打开来源工单' }).click();
          await panel.getByText('工单：order-b', { exact: true }).waitFor();
          assert.ok((await panel.innerText()).includes('执行：受阻'));
          await panel.getByRole('button', { name: '查看 Issue 关联' }).click();
          assert.equal(await panel.getByRole('link', { name: issue.key }).getAttribute('href'), issue.url);
          assert.equal(legacyRoomRequests, 0, 'Historical source navigation does not invoke liveness routes');
          await panel.getByRole('button', { name: '返回任务看板' }).click();
          await page.getByRole('button', { name: 'PR 巡检', exact: true }).click();
          await panel.getByRole('button', { name: repo }).click();
          const draft = panel.getByRole('link', { name: 'PR #44 · Draft' });
          assert.equal(await draft.getAttribute('href'), `https://github.com/${repo}/pull/44`);
          await panel.getByText('未见台账关联；请核对，不自动认领').waitFor();
          assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth
            && document.documentElement.scrollWidth <= innerWidth));
          patrolUnavailable = true;
          await panel.getByRole('button', { name: '刷新记录' }).click();
          await panel.getByText('权限不足或仓库不可读').waitFor();
          assert.equal(await draft.count(), 0);
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await site.close();
  }
});

test('cleanup stays recognizable and refreshes through ledger drift on desktop and mobile', async () => {
  const site = await serveLocalSite();
  try {
    const browser = await launchBrowser();
    try {
      for (const width of [1280, 360, 390]) {
        const context = await browser.newContext({
          viewport: { width, height: 900 }, isMobile: width < 768, hasTouch: width < 768, serviceWorkers: 'block',
        });
        try {
          const page = await context.newPage();
          await page.route((url) => url.pathname === '/app.js', async (route) => {
            const response = await route.fetch();
            const script = await response.text();
            assert.ok(script.includes('window.uxFixture = {'));
            await route.fulfill({ response, body: script.replaceAll('window.uxFixture = {', 'window.uxFixture = { handleHubEvent,') });
          });
          const orders = Array.from({ length: 234 }, (_, i) => ({
            workOrderId: `order-${i}`, roomId: 'sm', title: `Task ${i}`,
            status: 'blocked', bucket: i < 2 ? 'needs_decision' : 'completed_digest',
          }));
          const requests = [];
          let cleaned = false, drift = true, completePost;
          const postPending = new Promise((resolve) => { completePost = resolve; });
          await page.route('**/api/super-master/work-orders?*', async (route) => {
            const params = new URL(route.request().url()).searchParams;
            const offset = Number(params.get('offset')), limit = Number(params.get('limit'));
            requests.push([limit, offset]);
            const total = cleaned && !(offset === 0 && drift) ? 233 : 234;
            if (cleaned && offset !== 0) drift = false;
            const workOrders = orders.slice(offset, Math.min(offset + limit, total));
            await route.fulfill({ json: { offset, total, hasMore: offset + workOrders.length < total, workOrders } });
          });
          let posts = 0;
          await page.route('**/api/super-master/work-orders/bulk-resolve', async (route) => {
            posts++;
            assert.equal(route.request().method(), 'POST');
            assert.equal(route.request().postDataJSON().scope, 'stale');
            await postPending;
            cleaned = true;
            await route.fulfill({ json: { workOrders: [], resolvedCount: 1, remainingCount: 0 } });
          });
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.locator('#sm-ledger-btn').evaluate((button) => button.classList.remove('hidden'));
          await page.locator('#sm-ledger-btn').click();
          const cleanup = page.locator('[data-bulk-resolve="stale"]');
          await cleanup.waitFor();
          for (const theme of ['tech', 'business', 'playful']) {
            await page.locator('html').evaluate((html, name) => { html.dataset.theme = name; }, theme);
            const metrics = await cleanup.evaluate((button) => {
              const css = getComputedStyle(button), row = button.parentElement;
              const hint = button.nextElementSibling, bounds = button.getBoundingClientRect();
              return {
                border: parseFloat(css.borderTopWidth),
                borderColor: css.borderTopColor,
                background: css.backgroundColor,
                distinctText: css.color !== getComputedStyle(hint).color,
                height: bounds.height,
                fits: row.scrollWidth <= row.clientWidth && bounds.right <= innerWidth
                  && document.documentElement.scrollWidth <= innerWidth,
              };
            });
            assert.ok(metrics.border >= 1 && metrics.borderColor !== 'rgba(0, 0, 0, 0)'
              && metrics.background !== 'rgba(0, 0, 0, 0)' && metrics.distinctText
              && metrics.height >= 36 && metrics.fits, `${width}px ${theme}: ${JSON.stringify(metrics)}`);
          }
          if (width === 1280) {
            const fill = () => cleanup.evaluate((button) => getComputedStyle(button).backgroundColor);
            const idleFill = await fill();
            await cleanup.hover();
            assert.notEqual(await fill(), idleFill, 'pointer hover changes the fill');
          }
          requests.length = 0;
          page.once('dialog', (dialog) => dialog.accept());
          if (width < 768) await cleanup.tap();
          else await cleanup.click();
          assert.equal(await cleanup.isDisabled(), true);
          assert.equal(await cleanup.evaluate((button) => getComputedStyle(button).cursor), 'not-allowed');
          await page.evaluate(async () => {
            for (let i = 0; i < 12; i++) {
              window.uxFixture.handleHubEvent({
                type: 'room.work_order', sessionId: 'sm',
                payload: { workOrder: { roomId: 'sm', workOrderId: 'order-233', status: 'blocked', updatedAt: new Date().toISOString() } },
              });
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
          });
          assert.deepEqual(requests, [], 'realtime order updates during the pending POST must not fetch the ledger');
          completePost();
          await page.getByRole('status').filter({ hasText: '已关闭 1 条历史项' }).waitFor();
          await page.locator('[data-bulk-resolve="stale"]:enabled').waitFor();
          assert.equal(await page.locator('#sm-ledger-error').isVisible(), false);
          assert.equal(posts, 1);
          assert.deepEqual(requests, [[100, 0], [100, 100], [100, 0], [100, 100], [100, 200]]);
          console.log(`[decision-inbox-cleanup] ${width}px: three themes and POST → drift → refresh passed`);
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await site.close();
  }
});
