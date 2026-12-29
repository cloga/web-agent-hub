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

test('tool telemetry stays out of message footers, labels trace steps, and reports both windows without leaking denied data', async (t) => {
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
            const { state, renderMessages } = window.uxFixture;
            state.messages[1].reasoningMeta = { failureKinds: { not_found: 2, timeout: 1 }, actionableToolFailures: 1 };
            renderMessages();
          }, theme);
          await page.locator('.msg-row.assistant .msg-actions').waitFor({ state: 'attached' });
          assert.equal(await page.locator('.msg-actions .tool-telemetry-badge').count(), 0);

          await page.evaluate(() => {
            const { handleHubEvent } = window.uxFixture;
            handleHubEvent({ type: 'turn.state', sessionId: 'chat', payload: {
              active: true, turnId: 'telemetry', traceRevision: 3, totalCount: 3, tools: [
                { label: 'lookup', ordinal: 1, revision: 1, status: 'failed', errorKind: 'not_found', at: 100 },
                { label: 'fetch', ordinal: 2, revision: 2, status: 'failed', errorKind: 'timeout', at: 200 },
                { label: 'other', ordinal: 3, revision: 3, status: 'failed', errorKind: 'PRIVATE_ARGS', at: 300 },
              ],
            } });
          });
          assert.deepEqual(windows, []);
          const disclosure = page.locator('.activity-trace');
          if (await disclosure.getAttribute('open') === null) await disclosure.locator('summary').click();
          const trace = page.locator('.activity-trace-list');
          await trace.locator('.is-benign').getByText('未找到（404 类）', { exact: true }).waitFor();
          await trace.locator('.is-actionable').getByText('超时', { exact: true }).waitFor();
          assert.equal(await trace.locator('.tool-telemetry-badge').count(), 2);
          assert.doesNotMatch(await trace.textContent(), /PRIVATE_ARGS/);
          if (width < 768) await page.locator('#menu-btn').click();
          await page.getByRole('button', { name: '工具遥测', exact: true }).click();
          const panel = page.getByRole('dialog', { name: '工具遥测', exact: true });
          const status = panel.getByRole('status');
          await panel.getByText('P95 1.80 s · 平均 700 ms · 最长 2.50 s').waitFor();
          assert.deepEqual(windows, [24]);
          assert.equal(await panel.getByRole('button', { name: '24h' }).getAttribute('aria-pressed'), 'true');
          assert.equal(await status.textContent(), '1 轮 · 4 次调用 · 失败率 75.0%');
          assert.equal(await panel.locator('.is-benign').textContent(), '未找到 2');
          assert.equal(await panel.locator('.is-actionable').textContent(), '非 404 失败 1');
          await panel.getByRole('heading', { name: '非 404 失败', exact: true }).waitFor();
          assert.doesNotMatch(await panel.textContent(), /需处理/);
          assert.ok(await panel.evaluate((node) => [node, ...node.querySelectorAll('li')].every((el) =>
            el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1)));
          assert.ok(await panel.evaluate((node) => [...node.querySelectorAll('button')]
            .filter((el) => !el.closest('[hidden]') && getComputedStyle(el).display !== 'none')
            .every((el) => el.offsetHeight >= 36)));
          await panel.getByRole('button', { name: '7d' }).click();
          await status.getByText('该时间范围内暂无工具样本。').waitFor();
          assert.deepEqual(windows, [24, 168]);
          assert.equal(await panel.getByRole('button', { name: '7d' }).getAttribute('aria-pressed'), 'true');
          for (const [code, message] of [[401, '登录已失效，请重新登录。'], [403, '当前身份无权查看工具遥测。']]) {
            await panel.getByRole('button', { name: '24h' }).click();
            await panel.getByText('非 404 失败 1', { exact: true }).waitFor();
            reply = code;
            await panel.getByRole('button', { name: '24h' }).click();
            await status.getByText(message).waitFor();
            assert.equal(await panel.locator('.tool-telemetry-results').textContent(), '');
            reply = 200;
          }
          await panel.getByRole('button', { name: '24h' }).click();
          await panel.getByText('非 404 失败 1', { exact: true }).waitFor();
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

test('Azure cost telemetry tab renders daily trend SVG, health badge, service breakdown, and unconfigured state on desktop and mobile', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const costSample = {
    ok: true,
    configured: true,
    days: 14,
    currency: 'USD',
    scopeLabel: 'rg/web-agent-hub',
    totals: {
      totalCost: 6.4,
      dailyAverage: 0.45,
      latestCompleteDay: { date: '2026-12-22', cost: 2.1 },
      todayCost: 0.15,
      projectedMonthlyCost: 13.5,
      dailyBudget: 2.0,
    },
    health: { status: 'spike', baselineDailyCost: 0.42, ratioToBaseline: 5.0, reason: 'over_daily_budget' },
    daily: Array.from({ length: 14 }, (_, idx) => ({
      date: `2026-12-${String(idx + 10).padStart(2, '0')}`,
      cost: idx === 12 ? 2.1 : idx === 13 ? 0.15 : 0.4,
      partial: idx === 13,
    })),
    topServices: [
      { service: 'Azure Functions', cost: 4.2, share: 0.6563 },
      { service: 'Storage', cost: 2.2, share: 0.3437 },
    ],
  };

  for (const width of [1440, 390]) {
    await t.test(`${width}px`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 768, serviceWorkers: 'block' });
      try {
        await page.addInitScript(() => localStorage.setItem('hub_sidebar_language_v1', 'zh-CN'));
        let mode = 'configured';
        await page.route('**/api/tool-telemetry?*', (route) => route.fulfill({ status: 200, json: { totals: { calls: 0 } } }));
        await page.route('**/api/cost-telemetry*', (route) => {
          if (mode === 'unconfigured') {
            return route.fulfill({
              status: 200,
              json: {
                ok: true,
                configured: false,
                days: 30,
                setupGuide: {
                  rbacRole: 'Cost Management Reader',
                  requiredEnvVars: ['AZURE_COST_SUBSCRIPTION_ID', 'AZURE_COST_TENANT_ID'],
                  optionalEnvVars: ['AZURE_COST_RESOURCE_GROUP'],
                },
              },
            });
          }
          return route.fulfill({ status: 200, json: costSample });
        });
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        if (width < 768) await page.locator('#menu-btn').click();
        await page.getByRole('button', { name: '工具遥测', exact: true }).click();
        const panel = page.getByRole('dialog', { name: '工具遥测', exact: true });
        await panel.getByRole('tab', { name: 'Azure 费用', exact: true }).click();
        await panel.getByText('异常飙升', { exact: true }).waitFor();
        assert.equal(await panel.locator('.cost-trend-svg rect.cost-bar').count(), 14);
        await panel.getByText('Azure Functions', { exact: true }).waitFor();
        assert.ok(await panel.evaluate((node) => [node, ...node.querySelectorAll('li, .cost-kpi-card')].every((el) =>
          el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1)));
        assert.ok(await panel.evaluate((node) => [...node.querySelectorAll('button')]
          .filter((el) => !el.closest('[hidden]') && getComputedStyle(el).display !== 'none')
          .every((el) => el.offsetHeight >= 36)));

        mode = 'unconfigured';
        await panel.getByRole('button', { name: '30d', exact: true }).click();
        await panel.getByText('AZURE_COST_SUBSCRIPTION_ID（必填）', { exact: true }).waitFor();
      } finally {
        await page.close();
      }
    });
  }
});

test('Volcengine cost telemetry tab renders CNY daily trend SVG (UTC+8), product breakdown, and vault setup guide on desktop and mobile', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const volcSample = {
    ok: true,
    provider: 'volcengine',
    timezone: 'UTC+8',
    configured: true,
    days: 14,
    currency: 'CNY',
    scopeLabel: 'ak/AKLT12…',
    totals: {
      totalCost: 88.5,
      dailyAverage: 6.5,
      latestCompleteDay: { date: '2026-12-22', cost: 7.2 },
      todayCost: 4.0,
      projectedMonthlyCost: 195.0,
      dailyBudget: 20.0,
    },
    health: { status: 'normal', baselineDailyCost: 6.4, ratioToBaseline: 1.13, reason: 'within_baseline' },
    daily: Array.from({ length: 14 }, (_, idx) => ({
      date: `2026-12-${String(idx + 10).padStart(2, '0')}`,
      cost: idx === 13 ? 4.0 : 6.5,
      partial: idx === 13,
    })),
    topServices: [
      { service: '豆包语音', cost: 58.5, share: 0.661 },
      { service: '火山方舟', cost: 30.0, share: 0.339 },
    ],
  };

  for (const width of [1440, 390]) {
    await t.test(`${width}px`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 768, serviceWorkers: 'block' });
      try {
        await page.addInitScript(() => localStorage.setItem('hub_sidebar_language_v1', 'zh-CN'));
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));
        page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
        let mode = 'configured';
        const requestedUrls = [];
        await page.route('**/api/tool-telemetry?*', (route) => route.fulfill({ status: 200, json: { totals: { calls: 0 } } }));
        await page.route('**/api/cost-telemetry*', (route) => {
          requestedUrls.push(route.request().url());
          if (mode === 'unconfigured') {
            return route.fulfill({
              status: 200,
              json: {
                ok: true,
                provider: 'volcengine',
                timezone: 'UTC+8',
                configured: false,
                days: 30,
                currency: 'CNY',
                vaultKeyId: 'volcengine_billing',
                setupGuide: {
                  vaultLabel: '火山引擎费用 (Billing OpenAPI)',
                  iamPolicy: 'BillingReadOnlyAccess',
                  requiredEnvVars: ['VOLCENGINE_COST_ACCESS_KEY_ID', 'VOLCENGINE_COST_SECRET_ACCESS_KEY'],
                  optionalEnvVars: ['VOLCENGINE_COST_DAILY_BUDGET'],
                },
              },
            });
          }
          return route.fulfill({ status: 200, json: volcSample });
        });
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        if (width < 768) await page.locator('#menu-btn').click();
        await page.getByRole('button', { name: '工具遥测', exact: true }).click();
        const panel = page.getByRole('dialog', { name: '工具遥测', exact: true });
        await panel.getByRole('tab', { name: '火山引擎费用', exact: true }).click();
        await panel.getByText('消费正常', { exact: true }).waitFor();
        await panel.getByRole('heading', { name: '每日消费趋势（UTC+8）', exact: true }).waitFor();
        await panel.getByText('¥88.50', { exact: true }).waitFor();
        assert.equal(await panel.locator('.cost-trend-svg rect.cost-bar').count(), 14);
        await panel.getByText('豆包语音', { exact: true }).waitFor();
        assert.ok(requestedUrls.some((u) => u.includes('provider=volcengine')));
        assert.ok(await panel.evaluate((node) => [node, ...node.querySelectorAll('li, .cost-kpi-card')].every((el) =>
          el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1)));
        assert.ok(await panel.evaluate((node) => [...node.querySelectorAll('button')]
          .filter((el) => !el.closest('[hidden]') && getComputedStyle(el).display !== 'none')
          .every((el) => el.offsetHeight >= 36)));

        mode = 'unconfigured';
        await panel.getByRole('button', { name: '30d', exact: true }).click();
        await panel.getByRole('button', { name: '前往能力密钥库配置', exact: true }).waitFor();
        await panel.getByText('VOLCENGINE_COST_ACCESS_KEY_ID（必填）', { exact: true }).waitFor();
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  }
});

test('Turn health tab reads nested turns.byStorageMode, turns.latency, turns.tokens, and friction keys from /api/telemetry/summary', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const summarySample = {
    ok: true,
    windowHours: 24,
    generatedAt: '2026-12-29T04:00:00.000Z',
    turns: {
      total: 40,
      byFinishReason: { completed: 37, stopped: 2, failed: 1 },
      completionRate: 0.925,
      byStorageMode: { cloud: 31, relay: 9 },
      byAdapterType: { 'copilot-sdk': 28, dsh: 12 },
      latency: {
        ttftP50Ms: 650,
        ttftP95Ms: 2400,
        totalP50Ms: 5200,
        totalP95Ms: 18500,
        avgTtftMs: 780,
        avgToolWaitMs: 3100,
        avgApprovalWaitMs: null,
        avgGenerationMs: 4200,
      },
      tokens: {
        inputTokens: 125000,
        cachedInputTokens: 75000,
        outputTokens: 18400,
        reasoningTokens: 4200,
        cacheHitRate: 0.6,
        avgContextPct: 42.5,
        compactionCount: 3,
      },
      tools: { totalCalls: 90, totalFailures: 4, loopDetections: 0, traceIncompleteTurns: 0 },
      journal: { samples: 35, avgBytes: 64 * 1024 * 1024, p95Bytes: 180 * 1024 * 1024, maxBytes: 270 * 1024 * 1024, over250MbTurns: 2 },
    },
    friction: {
      totalEvents: 21,
      stopClicked: 2,
      stopRate: 0.05,
      steered: 4,
      queued: 3,
      approvalDecided: 5,
      approvalRejected: 1,
      approvalRejectRate: 0.2,
      avgApprovalWaitMs: 1500,
      replyCopied: 6,
      deliverableOpened: 1,
      modelSwitched: 3,
      wsReconnected: 2,
      wsFallbackPolling: 0,
      clientErrors: 1,
    },
    failureClusters: [
      { signature: 'copilot-sdk|gemini-4-neon|completed|not_found', adapterType: 'copilot-sdk', model: 'gemini-4-neon', count: 4 },
    ],
  };

  for (const width of [1440, 390]) {
    await t.test(`${width}px`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 768, serviceWorkers: 'block' });
      try {
        await page.addInitScript(() => localStorage.setItem('hub_sidebar_language_v1', 'zh-CN'));
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));
        page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
        await page.route('**/api/tool-telemetry?*', (route) => route.fulfill({ status: 200, json: { totals: { calls: 0 } } }));
        await page.route('**/api/telemetry/summary?*', (route) => route.fulfill({ status: 200, json: summarySample }));
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        if (width < 768) await page.locator('#menu-btn').click();
        await page.getByRole('button', { name: '工具遥测', exact: true }).click();
        const panel = page.getByRole('dialog', { name: '工具遥测', exact: true });
        await panel.getByRole('tab', { name: '轮次健康', exact: true }).click();
        await panel.getByText('Cloud 31 · Relay 9', { exact: true }).waitFor();
        await panel.getByText('5.0%', { exact: true }).waitFor();
        await panel.getByText('2.40 s', { exact: true }).waitFor();
        await panel.getByText('780 ms', { exact: true }).waitFor();
        await panel.getByText('3.10 s', { exact: true }).waitFor();
        await panel.getByText('1.50 s', { exact: true }).waitFor();
        await panel.getByText('4.20 s', { exact: true }).waitFor();
        await panel.getByText('125.0k / 18.4k', { exact: true }).waitFor();
        await panel.getByText('60.0%', { exact: true }).waitFor();
        await panel.getByText('42.5%', { exact: true }).waitFor();
        await panel.getByText('180 MB / 270 MB', { exact: true }).waitFor();
        const frictionText = await panel.locator('.th-friction-list').textContent();
        assert.match(frictionText, /Stop2/);
        assert.match(frictionText, /Steer4/);
        assert.match(frictionText, /切模型3/);
        assert.match(frictionText, /复制回复6/);
        assert.match(frictionText, /WS 重连2/);
        assert.match(frictionText, /前端报错1/);
        assert.ok(await panel.evaluate((node) => [node, ...node.querySelectorAll('li, .cost-kpi-card, .th-metric-row')].every((el) =>
          el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1)));
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  }
});
