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
      const context = await browser.newContext({ viewport: { width, height: 900 }, locale: 'zh-CN', serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        const runtimeErrors = [];
        const consoleErrors = [];
        const failedRequests = [];
        const badResponses = [];
        let expected400 = 0;
        page.on('pageerror', (error) => runtimeErrors.push(error.message));
        page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
        page.on('requestfailed', (request) => failedRequests.push({ url: request.url(), error: request.failure() }));
        page.on('response', (response) => {
          if (response.status() < 400) return;
          if (response.status() === 400 && new URL(response.url()).pathname === '/api/memory'
            && response.request().method() === 'POST') expected400++;
          else badResponses.push({ url: response.url(), status: response.status() });
        });
        const items = [];
        let failWrite = false;
        const draft = { title: 'Improve smoke checks', content: '<img src=x onerror=alert(1)>' + '界'.repeat(350), category: 'decision' };
        const proposals = ['first', 'second'].map((id) => ({
          id, revision: `${id}-reviewed`, status: 'pending', mode: 'update', scope: 'repo:acme/docs',
          evidenceRef: { type: 'work_order', roomId: 'room_test', workOrderId: 'work_order_123' },
          reason: `Reason ${id}`, before: { ...draft, content: 'Previous item' }, after: draft,
          reviewBy: '2027-01-01T00:00:00Z',
        }));
        let proposalReads = 0;
        const reviewActions = [];
        await page.route('**/api/toolkit-catalog', (route) => route.fulfill({ json: { toolkits: [] } }));
        await page.route('**/api/super-master/policy', (route) => route.fulfill({ json: { policy: {} } }));
        await page.route(/\/api\/memory(?:\/[^/?]+)?(?:\?.*)?$/, async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          const method = request.method();
          let response;
          let status = 200;
          if (method === 'GET') {
            const scope = url.searchParams.get('scope');
            const matching = items.filter((item) => scope ? item.scope === scope : !item.scope.startsWith('repo:'));
            response = { ok: true, items: matching, maxItems: 40,
              activeCount: matching.filter((item) => item.active !== false && item.memoryStatus !== 'expired').length };
          } else if (failWrite) {
            status = 400;
            response = { ok: false, error: '疑似凭据不能写入长期记忆。' };
          } else if (method === 'POST') {
            const item = { ...request.postDataJSON(), id: 'memory-one', active: true, readOnly: false };
            items.push(item);
            response = { ok: true, item };
          } else {
            const item = items.find((entry) => entry.id === url.pathname.split('/').at(-1));
            Object.assign(item, method === 'DELETE' ? { active: false } : request.postDataJSON());
            response = { ok: true, item };
          }
          await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(response) });
        });
        await page.route('**/api/memory/proposals**', (route) => {
          const method = route.request().method();
          if (method === 'GET') {
            proposalReads++;
            return route.fulfill({ json: { pendingCount: proposals.filter((row) => row.status === 'pending').length,
              maxPending: 20, proposals } });
          }
          const [, id, action] = new URL(route.request().url()).pathname.split('/').slice(-3);
          const index = proposals.findIndex((row) => row.id === id);
          const proposal = proposals[index];
          const { revision } = route.request().postDataJSON();
          reviewActions.push({ id, action, revision });
          if (action === 'apply') Object.assign(proposal, { status: 'applied', revision: `${id}-applied` });
          else proposals.splice(index, 1);
          return route.fulfill({ json: { proposal } });
        });
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate((value) => {
          document.documentElement.setAttribute('data-theme', value);
          document.getElementById('sm-policy-btn').click();
        }, theme);
        await page.locator('#sm-policy-modal:not(.hidden)').waitFor();
        assert.equal(await page.locator('#sm-memory-section').getAttribute('open'), null);
        await page.locator('#sm-memory-section > summary').click();
        await page.locator('#sm-memory-status').filter({ hasText: '0/40' }).waitFor();
        const proposalPanel = page.locator('#sm-memory-proposals');
        assert.equal(await proposalPanel.isVisible(), false);
        assert.equal(proposalReads, 0);
        await page.evaluate(() => { window.uxFixture.state.member.role = 'owner'; });
        await page.locator('#sm-memory-refresh').click();
        await proposalPanel.locator('summary').click();
        const first = proposalPanel.locator('article').filter({ hasText: 'Reason first' });
        const second = proposalPanel.locator('article').filter({ hasText: 'Reason second' });
        await first.getByText(/room_test \/ work_order_123/).waitFor();
        await first.getByText('Previous item').waitFor();
        assert.equal(await first.locator('img').count(), 0);
        assert.ok((await first.textContent()).includes(draft.content));
        const proposalBounds = await first.evaluate((element) => ({
          overflow: document.documentElement.scrollWidth > innerWidth || element.scrollWidth > element.clientWidth + 1,
          buttons: [...element.querySelectorAll('button')].map((button) => button.getBoundingClientRect().height),
        }));
        assert.equal(proposalBounds.overflow, false);
        assert.ok(proposalBounds.buttons.every((height) => height >= 36));
        if (process.env.MEMORY_SCREENSHOT_DIR) {
          await fs.mkdir(process.env.MEMORY_SCREENSHOT_DIR, { recursive: true });
          await first.getByRole('button', { name: '应用', exact: true }).scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(process.env.MEMORY_SCREENSHOT_DIR, `dreaming-${theme}-${width}.png`) });
        }
        await first.getByRole('button', { name: '应用', exact: true }).click();
        await first.getByText('已应用').waitFor();
        await first.getByRole('button', { name: '撤销', exact: true }).click();
        await first.waitFor({ state: 'detached' });
        await second.getByRole('button', { name: '忽略', exact: true }).click();
        await proposalPanel.getByText('暂无可审阅或撤销的提案。').waitFor();
        assert.deepEqual(reviewActions, [
          { id: 'first', action: 'apply', revision: 'first-reviewed' },
          { id: 'first', action: 'undo', revision: 'first-applied' },
          { id: 'second', action: 'ignore', revision: 'second-reviewed' },
        ]);
        const title = '长期决策' + '界'.repeat(70);
        const content = '<img src=x onerror=alert(1)>' + '记'.repeat(360);
        await page.locator('#sm-memory-category').selectOption('decision');
        await page.locator('#sm-memory-kind').selectOption('fact');
        await page.locator('#sm-memory-expiry').selectOption('14');
        await page.locator('#sm-memory-title').fill(title);
        await page.locator('#sm-memory-content').fill(content);
        await page.locator('#sm-memory-add').click();
        await page.locator('#sm-memory-list article').waitFor();
        assert.equal(items[0].ttlDays, 14);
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
        items.push({ id: 'old-fact', scope: 'repo:acme/docs', category: 'decision', title: 'Old fact',
          content: 'An expired reference.', readOnly: true, memoryStatus: 'expired' });
        await page.locator('#sm-memory-filter').fill('repo:acme/docs');
        await page.locator('#sm-memory-refresh').click();
        await page.locator('#sm-memory-list').getByText(/已到期/).waitFor();
        assert.equal(await page.locator('#sm-memory-form').isVisible(), false);
        await page.locator('#sm-memory-filter').clear();
        await page.locator('#sm-memory-refresh').click();
        await page.locator('#sm-memory-form').waitFor();
        failWrite = true;
        await page.locator('#sm-memory-title').fill('Invalid secret');
        await page.locator('#sm-memory-content').fill('Bearer example');
        await page.locator('#sm-memory-add').click();
        await page.locator('#sm-memory-error:not(.hidden)').waitFor();
        assert.match(await page.locator('#sm-memory-error').textContent(), /凭据/);
        assert.equal(await page.locator('#sm-memory-title').inputValue(), 'Invalid secret');
        await page.locator('#sm-memory-add:enabled').waitFor();
        assert.deepEqual(runtimeErrors, []);
        assert.deepEqual(failedRequests, []);
        assert.deepEqual(badResponses, []);
        assert.equal(expected400, 1);
        assert.deepEqual(consoleErrors, ['Failed to load resource: the server responded with a status of 400 (Bad Request)']);
      } finally { await context.close(); }
    })));
    assert.deepEqual(site.unexpected, []);
  } finally {
    await browser?.close();
    await site.close();
  }
});
