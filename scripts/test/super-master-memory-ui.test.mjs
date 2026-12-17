import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

test('Super Master memory UI CRUD, failures and layout at 360/390/1280 in all themes', { concurrency: 3 }, async (t) => {
  const site = await serveLocalSite();
  let browser;
  try {
    browser = await launchBrowser();
    const cases = [360, 390, 1280].flatMap((width) =>
      ['tech', 'business', 'playful'].map((theme) => ({ width, theme })));
    await Promise.all(cases.map(({ width, theme }) => t.test(`${width}px/${theme}`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        const runtimeErrors = [];
        page.on('pageerror', (error) => runtimeErrors.push(error.message));
        const items = [];
        let failWrite = false;
        await page.route('**/api/toolkit-catalog', (route) => route.fulfill({ json: { toolkits: [] } }));
        await page.route('**/api/super-master/**', async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          let response = { policy: {} };
          let status = 200;
          if (url.pathname.includes('/memory')) {
            const method = request.method();
            if (method === 'GET') response = { ok: true, items: items.filter((item) => item.active !== false),
              activeCount: items.filter((item) => item.active !== false).length, maxItems: 40, promptChars: items.length ? 180 : 0, maxPromptChars: 2400 };
            else if (failWrite) { status = 400; response = { ok: false, error: '疑似凭据不能写入长期记忆。' }; }
            else if (method === 'POST') {
              const item = { ...request.postDataJSON(), id: 'memory-one', active: true };
              items.push(item);
              response = { ok: true, item };
            } else {
              const item = items.find((entry) => entry.id === url.pathname.split('/').at(-1));
              Object.assign(item, method === 'DELETE' ? { active: false } : request.postDataJSON());
              response = { ok: true, item };
            }
          }
          await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(response) });
        });
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate((value) => {
          document.documentElement.setAttribute('data-theme', value);
          document.getElementById('sm-policy-btn').click();
        }, theme);
        await page.locator('#sm-policy-modal:not(.hidden)').waitFor();
        assert.equal(await page.locator('#sm-memory-section').getAttribute('open'), null);
        await page.locator('#sm-memory-section summary').click();
        await page.locator('#sm-memory-status').filter({ hasText: '0/40' }).waitFor();
        const title = '长期决策' + '界'.repeat(70);
        const content = '<img src=x onerror=alert(1)>' + '记'.repeat(360);
        await page.locator('#sm-memory-category').selectOption('decision');
        await page.locator('#sm-memory-title').fill(title);
        await page.locator('#sm-memory-content').fill(content);
        await page.locator('#sm-memory-add').click();
        await page.locator('#sm-memory-list article').waitFor();
        assert.equal(await page.locator('#sm-memory-list img').count(), 0);
        assert.equal(await page.locator('#sm-memory-list p').textContent(), `${content.slice(0, 119)}…`);
        await page.locator('#sm-memory-list button').filter({ hasText: /^置顶$/ }).click();
        await page.locator('#sm-memory-list strong').filter({ hasText: '★' }).waitFor();
        await page.locator('#sm-memory-list button').filter({ hasText: '取消置顶' }).click();
        await page.locator('#sm-memory-list button').filter({ hasText: /^置顶$/ }).waitFor();
        await page.evaluate(() => {
          document.getElementById('sm-memory-refresh').click();
          document.getElementById('sm-memory-refresh').click();
        });
        await page.locator('#sm-memory-list article').waitFor();
        assert.equal(await page.locator('#sm-memory-list article').count(), 1);
        const cancel = page.locator('#sm-memory-cancel');
        assert.equal(await cancel.isVisible(), false);
        await page.locator('#sm-memory-list').getByRole('button', { name: '编辑', exact: true }).click();
        await cancel.waitFor();
        assert.equal(await page.locator('#sm-memory-title').inputValue(), title);
        const metrics = await page.evaluate(() => {
          const section = document.getElementById('sm-memory-section');
          const bounds = section.getBoundingClientRect();
          return {
            overflow: section.scrollWidth > section.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth,
            controlsOutside: [...section.querySelectorAll('input,select,textarea,button')].filter((element) => {
              if (!element.getClientRects().length) return false;
              const rect = element.getBoundingClientRect();
              return rect.left < bounds.left - 1 || rect.right > bounds.right + 1;
            }).length,
            textareaFont: getComputedStyle(document.getElementById('sm-memory-content')).fontSize,
          };
        });
        assert.equal(metrics.overflow, false, `${theme}/${width}: horizontal overflow`);
        assert.equal(metrics.controlsOutside, 0, `${theme}/${width}: control escapes section`);
        if (width < 768) assert.equal(metrics.textareaFont, '16px');
        await page.locator('#sm-memory-title').fill('已编辑的长期决策');
        await page.locator('#sm-memory-add').click();
        await page.locator('#sm-memory-list strong').filter({ hasText: '已编辑的长期决策' }).waitFor();
        assert.equal(await cancel.isVisible(), false);
        if (process.env.MEMORY_SCREENSHOT_DIR) {
          await fs.mkdir(process.env.MEMORY_SCREENSHOT_DIR, { recursive: true });
          await page.screenshot({ path: path.join(process.env.MEMORY_SCREENSHOT_DIR, `${theme}-${width}.png`), fullPage: true });
        }
        await page.locator('#sm-memory-list button').filter({ hasText: '归档删除' }).click();
        await page.locator('#sm-memory-status').filter({ hasText: '0/40' }).waitFor();
        failWrite = true;
        await page.locator('#sm-memory-title').fill('Invalid secret');
        await page.locator('#sm-memory-content').fill('Bearer example');
        await page.locator('#sm-memory-add').click();
        await page.locator('#sm-memory-error:not(.hidden)').waitFor();
        assert.match(await page.locator('#sm-memory-error').textContent(), /凭据/);
        assert.equal(await page.locator('#sm-memory-title').inputValue(), 'Invalid secret');
        await page.locator('#sm-memory-add:enabled').waitFor();
        assert.deepEqual(runtimeErrors, []);
      } finally { await context.close(); }
    })));
    assert.deepEqual(site.unexpected, []);
  } finally {
    await browser?.close();
    await site.close();
  }
});
