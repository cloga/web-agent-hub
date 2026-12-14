import assert from 'node:assert/strict';
import test from 'node:test';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

test('cleanup stays recognizable and refreshes through ledger drift on desktop and mobile', async () => {
  const site = await serveLocalSite();
  try {
    const browser = await launchBrowser();
    try {
      for (const width of [1280, 360, 390]) {
        const context = await browser.newContext({
          viewport: { width, height: 900 }, isMobile: width < 768, hasTouch: width < 768, serviceWorkers: 'block',
        });        try {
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

test('commitments mark a source, show a failed write, and reload across sessions without work-order counts', async () => {
  const site = await serveLocalSite();
  try {
    const browser = await launchBrowser();
    try {
      for (const width of [1280, 360, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width < 768,
          hasTouch: width < 768, serviceWorkers: 'block' });
        try {
          const page = await context.newPage();
          const saved = new Map();
          const attempts = [];
          const workOrder = { roomId: 'sm', workOrderId: 'linked-order', title: 'Linked example order',
            status: 'running', bucket: 'in_flight' };
          let rejectWrite = true;
          await page.route('**/api/super-master/work-orders?*', (route) =>
            route.fulfill({ json: { workOrders: [workOrder], offset: 0, total: 1, hasMore: false } }));
          await page.route('**/api/super-master/commitments?*', (route) => {
            const summary = { unlinked: { count: 0 }, due: { count: saved.size } };
            const payload = new URL(route.request().url()).searchParams.get('view') === 'summary'
              ? { summary } : { items: [...saved.values()] };
            return route.fulfill({ json: { ok: true, ...payload } });
          });
          await page.route('**/api/super-master/commitments/cm_*?*', (route) =>
            route.fulfill({ json: { ok: true, events: [{ at: '2026-01-03T00:00:00Z', action: 'defer', reason: 'Synthetic dependency' }] } }));
          await page.route('**/api/super-master/commitments', async (route) => {
            const body = route.request().postDataJSON();
            assert.equal(body.superMasterSessionId, 'chat');
            assert.equal(body.sourceMessageId, 'one');
            assert.deepEqual(body.acceptance, ['Release evidence']);
            attempts.push(body.itemKey);
            if (rejectWrite) return route.fulfill({ status: 503, json: { ok: false, error: 'Synthetic storage failure' } });
            const item = { ...body, id: 'cm_' + String(saved.size + 1).repeat(32), status: 'open', due: true, updatedAt: '2026-01-03T00:00:00Z',
              source: { sessionId: body.superMasterSessionId, messageId: body.sourceMessageId } };
            if (saved.size === 0) Object.assign(item, { workOrder, orderStatus: 'running' });
            saved.set(body.itemKey, item);
            await route.fulfill({ json: { ok: true, item } });
          });
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.evaluate(() => {
            const { state, renderMessages } = window.uxFixture;
            state.sessions[0].isSuperMaster = true;
            state.messages[0].senderId = state.member.memberId;
            renderMessages();
          });
          await page.getByRole('button', { name: '标记待跟进' }).click();
          const dialog = page.getByRole('dialog', { name: '从消息登记待跟进' });
          assert.equal(await dialog.getByLabel('事项').inputValue(), 'Please inspect the mobile layout.');
          await dialog.getByLabel('项目').fill('example/project');
          await dialog.getByLabel('下一步').fill('Inspect accepted delivery');
          await dialog.getByLabel('验收条件（每行一条）').fill('Release evidence');
          assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth
            && node.getBoundingClientRect().right <= innerWidth && getComputedStyle(node.querySelector('input')).fontSize === '16px'));
          await dialog.getByRole('button', { name: '确认' }).click();
          await dialog.getByRole('alert').filter({ hasText: 'Synthetic storage failure' }).waitFor();
          assert.equal(saved.size, 0);
          rejectWrite = false;
          await dialog.getByRole('button', { name: '确认' }).click();
          await page.getByRole('heading', { name: 'Please inspect the mobile layout.' }).waitFor();
          const tab = page.getByRole('tab', { name: /^待跟进/ });
          assert.equal(await tab.getAttribute('aria-selected'), 'true');
          assert.equal(await tab.locator('.inbox-count').count(), 0);
          assert.ok(await page.locator('#sm-ledger-filters, #sm-ledger-list, .commitment-card')
            .evaluateAll((nodes) => nodes.every((node) => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= innerWidth)));
          await page.reload();
          await page.evaluate(renderLocalState, 'idle');
          await page.evaluate(() => { window.uxFixture.state.activeSessionId = 'watch'; });
          await page.locator('#sm-ledger-btn').evaluate((button) => button.classList.remove('hidden'));
          await page.locator('#sm-ledger-btn').click();
          await page.getByRole('tab', { name: /待跟进.*未派 0.*到期 1/ }).waitFor();
          assert.equal(await page.getByRole('tab', { name: /待你拍板/ }).locator('.inbox-count').textContent(), '0');
          await page.getByRole('tab', { name: /待跟进/ }).click();
          await page.getByText('下一步：Inspect accepted delivery').waitFor();
          const source = new URL(await page.getByRole('link', { name: '原消息' }).getAttribute('href'));
          assert.equal(source.searchParams.get('session'), 'chat');
          assert.equal(source.searchParams.get('msg'), 'one');
          await page.getByText('变更记录', { exact: true }).click();
          await page.getByText('2026-01-03 · 暂缓 · Synthetic dependency').waitFor();
          await page.getByRole('button', { name: '查看工单' }).click();
          await page.locator('[data-ledger-wo-id="linked-order"].is-focus-highlight').waitFor();
          await page.locator('#sm-ledger-close').click();
          await page.evaluate(() => {
            const { state, renderMessages } = window.uxFixture;
            state.activeSessionId = 'chat';
            state.sessions[0].isSuperMaster = true;
            state.messages[0].senderId = state.member.memberId;
            renderMessages();
          });
          await page.getByRole('button', { name: '标记待跟进' }).click();
          assert.equal(await dialog.getByLabel('事项').inputValue(), 'Please inspect the mobile layout.');
          await dialog.getByLabel('项目').fill('example/project');
          await dialog.getByLabel('下一步').fill('Inspect separate approval');
          await dialog.getByLabel('验收条件（每行一条）').fill('Release evidence');
          await dialog.getByRole('button', { name: '确认' }).click();
          await page.getByText('下一步：Inspect separate approval').waitFor();
          assert.equal(saved.size, 2);
          assert.equal(attempts[0], attempts[1], 'same registration retries with the same key');
          assert.notEqual(attempts.at(-1), attempts[1], 'same title with different details uses a distinct key');
          console.log(`[commitments] ${width}px: write/replay, distinct same-title items, history, order focus and session reload passed`);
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
