import assert from 'node:assert/strict';
import test from 'node:test';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

const HOUR = 3600000;
const stats = (p50Ms, p90Ms) => ({ count: p50Ms === null ? 0 : 1, p50Ms, p90Ms });
function metrics(windowHours, isEmpty) {
  const sample = (p50, p90) => isEmpty ? stats(null, null) : stats(p50, p90);
  return {
    ok: true, windowHours,
    current: {
      mergedCount: isEmpty ? 0 : 1, totalMs: sample(2 * HOUR, 3 * HOUR),
      codingMs: sample(HOUR, HOUR), waitVerifyMs: sample(60000, 120000),
      reviewReworkMs: sample(59 * 60000, HOUR), releaseMs: stats(null, null),
      firstPassRate: isEmpty ? null : 1,
    },
    comparison: {
      totalP50: { trend: isEmpty ? 'insufficient_data' : 'improved', deltaPct: isEmpty ? null : -25 },
      totalP90: { trend: 'insufficient_data', deltaPct: null },
    },
    stalledOpenPrCount: isEmpty ? null : 2,
  };
}

test('PR metrics load only with the ledger; render both windows, themes and mobile sizes without overflow', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const width of [1280, 360, 390]) {
    for (const theme of ['business', 'tech']) {
      await t.test(`${width}px ${theme}`, async () => {
        const context = await browser.newContext({
          viewport: { width, height: 900 }, isMobile: width < 768, hasTouch: width < 768, serviceWorkers: 'block',
        });
        try {
          const page = await context.newPage();
          const windows = [];
          let reply = 200;
          await page.route('**/api/super-master/work-orders?*', (route) => route.fulfill({ json: { workOrders: [] } }));
          await page.route('**/api/super-master/pr-metrics?*', (route) => {
            assert.equal(route.request().method(), 'GET');
            const hours = Number(new URL(route.request().url()).searchParams.get('windowHours'));
            windows.push(hours);
            return route.fulfill({ status: reply, json: reply === 200 ? metrics(hours, hours === 168) : { ok: false } });
          });
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.locator('html').evaluate((html, name) => { html.dataset.theme = name; }, theme);
          assert.deepEqual(windows, [], 'initial navigation and member shell must not request metrics');
          await page.locator('#sm-ledger-btn').evaluate((button) => button.classList.remove('hidden'));
          await page.locator('#sm-ledger-btn').click();
          const strip = page.getByRole('region', { name: 'PR 交付耗时监控' });
          const status = strip.getByRole('status', { includeHidden: true });
          const details = strip.getByRole('button', { name: '阶段明细' });
          const summary = strip.locator('.pr-metrics-summary');
          await strip.getByText('改善 -25%', { exact: true }).waitFor();
          assert.deepEqual(windows, [24]);
          assert.match(await summary.innerText(), /2时[\s\S]+3时[\s\S]+100%/);
          await details.click();
          const phases = strip.locator('.pr-metrics-phase');
          assert.equal(await phases.count(), 4);
          assert.match(await phases.last().innerText(), /发布确认[\s\S]+P50 — · P90 —/);
          const layout = await strip.evaluate((node) => {
            const css = getComputedStyle(node);
            return {
              colorScheme: css.colorScheme,
              background: css.backgroundColor,
              fits: [node, node.parentElement, ...node.querySelectorAll('.pr-metrics-header, .pr-metrics-summary, .pr-metrics-phase')]
                .every((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1)
                && document.documentElement.scrollWidth <= innerWidth,
              touch: [...node.querySelectorAll('button')].every((button) => button.offsetHeight >= 32),
            };
          });
          assert.equal(layout.colorScheme, theme === 'tech' ? 'dark' : 'light');
          assert.equal(layout.background, theme === 'tech' ? 'rgb(37, 39, 44)' : 'rgb(236, 239, 243)');
          assert.ok(layout.fits, `overflow at ${width}px`);
          assert.ok(layout.touch, `small control at ${width}px`);
          await details.click();
          assert.equal(await phases.first().isVisible(), false);
          const weekly = strip.getByRole('button', { name: '7d' });
          const daily = strip.getByRole('button', { name: '24h' });
          await weekly.click();
          await status.getByText('该窗口暂无已合入 PR 样本', { exact: true }).waitFor();
          assert.equal(await weekly.getAttribute('aria-pressed'), 'true');
          assert.doesNotMatch(await strip.innerText(), /NaN|0秒|2时|100%/);
          await daily.click();
          await strip.getByText('改善 -25%', { exact: true }).waitFor();
          await details.click();
          for (const [code, message] of [
            [401, '登录已失效，请重新登录后刷新。'], [403, '当前身份无权查看 PR 交付数据。'],
            [503, '暂时无法读取 PR 交付数据，请刷新重试。'],
          ]) {
            reply = code;
            await page.locator('#sm-ledger-refresh-btn').click();
            await status.getByText(message, { exact: true }).waitFor();
            assert.equal(await summary.innerText(), '');
            assert.equal(await phases.count(), 0);
            assert.equal(await details.isVisible(), false);
            reply = 200;
            await page.locator('#sm-ledger-refresh-btn').click();
            await strip.getByText('改善 -25%', { exact: true }).waitFor();
          }
          await page.evaluate(renderLocalState, 'login');
          assert.equal(await summary.textContent(), '', 'sign-out drops the previous member’s data');
          assert.deepEqual(windows, [24, 168, 24, 24, 24, 24, 24, 24, 24]);
        } finally {
          await context.close();
        }
      });
    }
  }
});
