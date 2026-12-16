import assert from 'node:assert/strict';
import test from 'node:test';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

const longTool = `mcp_${'tool_'.repeat(12)}`;
const sample = {
  sampledTurns: 1, totals: { calls: 4, failureRate: 0.75, notFoundFailures: 2, actionableFailures: 1 },
  topFailing: [{ tool: longTool, calls: 4, actionableFailures: 1, actionableFailureRate: 0.25, notFoundFailures: 2 }],
  topSlow: [{ tool: longTool, p95Ms: 1800, maxMs: 2500, avgMs: 700 }],
};

test('tool telemetry distinguishes benign steps, renders both windows on three themes, and drops denied data', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const width of [1440, 390]) {
    for (const theme of ['business', 'tech', 'playful']) {
      await t.test(`${width}px ${theme}`, async () => {
        const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 768, serviceWorkers: 'block' });
        try {
          await page.addInitScript(() => localStorage.setItem('hub_sidebar_language_v1', 'zh-CN'));
          const windows = [];
          let reply = 200;
          await page.route('**/api/tool-telemetry?*', (route) => {
            assert.equal(route.request().method(), 'GET');
            const hours = Number(new URL(route.request().url()).searchParams.get('windowHours'));
            windows.push(hours);
            return route.fulfill({ status: reply, json: hours === 24 ? sample : { totals: { calls: 0 } } });
          });
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.evaluate((name) => {
            document.documentElement.dataset.theme = name;
            const { state, handleHubEvent, renderMessages } = window.uxFixture;
            state.messages[1].reasoningMeta = { failureKinds: { not_found: 2, timeout: 1 }, actionableToolFailures: 1 };
            renderMessages();
            handleHubEvent({ type: 'turn.state', sessionId: 'chat', payload: {
              active: true, turnId: 'telemetry', traceRevision: 3, totalCount: 3, tools: [
                { label: 'lookup', ordinal: 1, revision: 1, status: 'failed', errorKind: 'not_found', at: 100 },
                { label: 'fetch', ordinal: 2, revision: 2, status: 'failed', errorKind: 'timeout', at: 200 },
                { label: 'other', ordinal: 3, revision: 3, status: 'failed', errorKind: 'PRIVATE_ARGS', at: 300 },
              ],
            } });
          }, theme);
          assert.deepEqual(windows, []);
          const trace = page.locator('.activity-trace-list');
          assert.match(await trace.locator('.is-benign').textContent(), /404/);
          assert.match(await trace.locator('.is-actionable').textContent(), /超时/);
          assert.doesNotMatch(await trace.textContent(), /PRIVATE_ARGS/);
          assert.equal(await page.locator('.msg-actions .tool-telemetry-badge').count(), 2);
          if (width < 768) await page.locator('#menu-btn').click();
          await page.getByRole('button', { name: '工具遥测', exact: true }).click();
          const panel = page.getByRole('dialog', { name: '工具遥测', exact: true });
          const status = panel.getByRole('status');
          await panel.getByText('P95 1.80 s · 平均 700 ms · 最长 2.50 s').waitFor();
          assert.deepEqual(windows, [24]);
          assert.equal(await panel.locator('.is-benign').textContent(), '未找到 2');
          assert.equal(await panel.locator('.is-actionable').textContent(), '需处理 1');
          assert.ok(await panel.evaluate((node) => [node, ...node.querySelectorAll('li')].every((el) =>
            el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1)));
          assert.ok(await panel.evaluate((node) => [...node.querySelectorAll('button')].every((el) => el.offsetHeight >= 36)));
          await panel.getByRole('button', { name: '7d' }).click();
          await status.getByText('该时间范围内暂无工具样本。').waitFor();
          assert.equal(await panel.getByRole('button', { name: '7d' }).getAttribute('aria-pressed'), 'true');
          for (const [code, message] of [[401, '登录已失效，请重新登录。'], [403, '当前身份无权查看工具遥测。']]) {
            await panel.getByRole('button', { name: '24h' }).click();
            await panel.getByText('需处理 1', { exact: true }).waitFor();
            reply = code;
            await panel.getByRole('button', { name: '24h' }).click();
            await status.getByText(message).waitFor();
            assert.equal(await panel.locator('.tool-telemetry-results').textContent(), '');
            reply = 200;
          }
          await panel.getByRole('button', { name: '24h' }).click();
          await panel.getByText('需处理 1', { exact: true }).waitFor();
          await page.evaluate(renderLocalState, 'login');
          assert.equal(await page.locator('.tool-telemetry-panel').isVisible(), false);
          assert.equal(await page.locator('.tool-telemetry-results').textContent(), '');
        } finally {
          await page.close();
        }
      });
    }
  }
});
