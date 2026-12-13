import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

test('bucketless realtime updates count active, archived and human-boundary orders before a ledger refresh', async () => {
  const script = await readFile(new URL('../../web/decision-inbox.js', import.meta.url), 'utf8');
  const browser = {};
  runInNewContext(script, browser);
  const orders = [
    { status: 'running' },
    { status: 'failed', appends: [{ status: 'queued' }] },
    { status: 'failed', stoppedAt: '2026-12-10', verificationStatus: 'verifying' },
    { status: 'completed', humanResolvedAt: '2026-12-10' },
    { status: 'offline' },
    { status: 'blocked', escalationTier: 'needs_human_decision' },
    { status: 'failed', verificationStatus: 'superseded', escalationMeta: { reworkFailed: true },
      supersededBy: { workOrderId: 'unconfirmed' } },
    { status: 'failed', bucket: 'needs_decision' },
    { ...{ status: 'failed', bucket: 'needs_decision' }, ...{ status: 'running' } },
    { ...{ status: 'running', bucket: 'in_flight' }, ...{ status: 'stopped', verificationStatus: 'stopped' } },
    { status: 'stopped', verificationStatus: 'stopped', pendingHumanApproval: true },
    { status: 'completed', verificationStatus: 'verified', bucket: 'in_flight' },
    { status: 'failed', bucket: 'in_flight' },
    { status: 'blocked', escalationTier: 'needs_human_decision', bucket: 'in_flight' },
    { status: 'failed', triageState: 'needs_lead_triage', bucket: 'in_flight' },
  ];
  assert.deepEqual({ ...browser.DecisionInboxCounts(orders) }, {
    needsDecision: 5, inFlight: 4, completedDigest: 6, total: 15,
  });
});

test('newest projected bucket wins over stale append, decision and triage fields in merged snapshots', async () => {
  const [script, app] = await Promise.all(['decision-inbox.js', 'app.js']
    .map((file) => readFile(new URL(`../../web/${file}`, import.meta.url), 'utf8')));
  const merge = app.match(/^  function mergeWorkOrderSnapshot\([\s\S]*?^  }/m);
  assert.ok(merge, 'production work-order snapshot merge');
  const browser = {};
  runInNewContext(`${script}\n${merge[0]}`, browser);
  const old = '2026-12-10', now = '2026-12-11';
  const active = { status: 'failed', updatedAt: old, inboxStateUpdatedAt: old, bucket: 'in_flight' };
  const ledger = { status: 'failed', updatedAt: now, inboxStateUpdatedAt: now, bucket: 'needs_decision',
    pendingHumanDecision: null, triageState: '' };
  for (const fields of [
    { appends: [{ status: 'running' }] },
    { humanDecisions: [{ status: 'pending' }] },
    { triageState: 'needs_lead_triage' },
  ]) {
    for (const pair of [[{ ...active, ...fields }, ledger], [ledger, { ...active, ...fields }]]) {
      assert.deepEqual({ ...browser.DecisionInboxCounts([browser.mergeWorkOrderSnapshot(...pair)]) },
        { needsDecision: 1, inFlight: 0, completedDigest: 0, total: 1 });
    }
  }
  const newActive = browser.mergeWorkOrderSnapshot(ledger, {
    status: 'failed', updatedAt: '2026-12-12', inboxStateUpdatedAt: '2026-12-12', bucket: 'in_flight',
  });
  assert.equal(browser.DecisionInboxCounts([newActive]).inFlight, 1);
  const bucketless = browser.mergeWorkOrderSnapshot(active, { status: 'completed', updatedAt: now });
  assert.equal(browser.DecisionInboxCounts([bucketless]).completedDigest, 1);
});

test('selected archive is stopped-only, safely retries, and refreshes the inbox at desktop and mobile widths', async () => {
  const site = await serveLocalSite();
  try {
    const browser = await launchBrowser();
    try {
      for (const width of [1280, 360, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, isMobile: width < 768, hasTouch: width < 768 });
        try {
          const extraIds = width === 1280 ? Array.from({ length: 99 }, (_, i) => `history-${i}`) : [];
          const selectedIds = ['old-a', 'old-b', ...extraIds];
          const orders = ['old-a', 'old-b', 'approval', 'active', 'done', ...extraIds].map((workOrderId, i) => ({
            workOrderId, roomId: 'sm', title: `Task ${i}`, status: i === 3 ? 'running' : 'completed',
            verificationStatus: 'escalated', verificationAttempts: 2, bulkArchiveEligible: i < 2 || i > 4,
            bucket: i === 3 ? 'in_flight' : i === 4 ? 'completed_digest' : 'needs_decision',
            pendingHumanApproval: i === 2,
          }));
          const posts = [];
          const failBatch = extraIds.length ? 2 : 1;
          let refreshed = 0, archived = false, finishRequest, failedBatchStarted;
          const pendingBatch = new Promise((resolve) => { failedBatchStarted = resolve; });
          await page.route('**/api/super-master/work-orders?*', async (route) => {
            if (archived) refreshed++;
            const workOrders = orders.map((order) => archived && order.bulkArchiveEligible
              ? { ...order, bucket: 'completed_digest', bulkArchiveEligible: false, humanResolvedAt: new Date().toISOString() } : order);
            const params = new URL(route.request().url()).searchParams;
            const offset = Number(params.get('offset')), limit = Number(params.get('limit'));
            await route.fulfill({ json: { offset, total: workOrders.length, hasMore: offset + limit < workOrders.length,
              workOrders: workOrders.slice(offset, offset + limit) } });
          });
          await page.route('**/api/super-master/work-orders/bulk-resolve', async (route) => {
            const payload = route.request().postDataJSON();
            posts.push(payload);
            if (posts.length === failBatch) {
              await new Promise((resolve) => { finishRequest = resolve; failedBatchStarted(); });
              await route.fulfill({ status: 503, json: { error: 'Unavailable' } });
            } else {
              archived = posts.length > failBatch;
              await route.fulfill({ json: { workOrders: [], resolvedCount: payload.workOrderIds.length, remainingCount: 0 } });
            }
          });
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.locator('#sm-ledger-btn').evaluate((button) => button.classList.remove('hidden'));
          await page.locator('#sm-ledger-btn').click();
          const selectAll = page.getByRole('checkbox', { name: '全选本页已停止项' });
          const selectA = page.locator('[data-ledger-wo-id="old-a"]').getByRole('checkbox');
          const selectB = page.locator('[data-ledger-wo-id="old-b"]').getByRole('checkbox');
          const archiveButton = page.locator('[data-bulk-resolve="ids"]');
          await selectAll.waitFor({ timeout: 5000 });
          assert.equal(await archiveButton.isDisabled(), true);
          assert.equal(await page.locator('[data-ledger-wo-id="approval"]').getByRole('checkbox').count(), 0);
          await selectA.check();
          assert.match(await archiveButton.textContent(), /\(1\)/);
          assert.equal(await selectAll.evaluate((input) => input.indeterminate), true);
          await selectAll.check();
          assert.equal(await selectB.isChecked(), true);
          assert.ok((await archiveButton.textContent()).includes(`(${selectedIds.length})`));
          assert.equal(await page.locator('article input[type="checkbox"]:checked').count(), selectedIds.length);
          await selectAll.uncheck();
          assert.equal(await selectA.isChecked(), false);
          await selectAll.check();
          assert.equal(await archiveButton.evaluate((button) => {
            const box = button.getBoundingClientRect();
            return box.height >= 36 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
          }), true);
          page.on('dialog', async (dialog) => {
            assert.match(dialog.message(), /不会标记验收通过/);
            await dialog.accept();
          });
          await archiveButton.click();
          await pendingBatch;
          assert.equal(await archiveButton.isDisabled(), true);
          assert.equal(await selectAll.isDisabled(), true);
          assert.equal(posts.length, failBatch);
          finishRequest();
          await page.locator('[data-bulk-resolve="ids"]:enabled').waitFor();
          assert.match(await archiveButton.textContent(), extraIds.length ? /\(1\)/ : /\(2\)/);
          for (const tab of ['in_flight', 'completed_digest']) {
            await page.locator(`#inbox-tab-${tab}`).click();
            assert.equal(await archiveButton.count(), 0, tab);
          }
          await page.locator('#inbox-tab-needs_decision').click();
          await archiveButton.click();
          await page.getByRole('status').filter({ hasText: `已归档 ${selectedIds.length} 条所选工单` }).waitFor();
          assert.equal(posts.length, failBatch + 1);
          assert.deepEqual(posts.at(-1), posts.at(-2));
          const batches = posts.slice(0, -1);
          assert.equal(new Set(batches.map(({ idempotencyKey }) => idempotencyKey)).size, failBatch);
          assert.deepEqual(batches.flatMap(({ workOrderIds }) => workOrderIds), selectedIds);
          for (const { idempotencyKey, workOrderIds, scope, note } of batches) {
            assert.match(idempotencyKey, /^[\w-]{8,128}$/);
            assert.ok(workOrderIds.length <= 100);
            assert.equal(scope, 'ids');
            assert.equal(note, '用户在任务台账批量归档已停止项');
          }
          await page.locator('#inbox-tab-needs_decision .inbox-count').filter({ hasText: /^1$/ }).waitFor();
          assert.equal(await page.locator('[data-ledger-wo-id="old-a"]').count(), 0);
          assert.equal(await archiveButton.count(), 0);
          await page.locator('#inbox-tab-completed_digest').click();
          assert.equal(await page.locator('[data-ledger-wo-id="old-a"]').getByRole('checkbox').count(), 0);
          assert.match(await page.locator('[data-ledger-wo-id="old-a"]').textContent(), /人工归档 · 非自动验收/);
          assert.ok(refreshed > 0);
        } finally {
          await page.close();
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
