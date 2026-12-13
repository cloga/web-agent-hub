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
