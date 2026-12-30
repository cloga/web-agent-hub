import assert from 'node:assert/strict';
import test from 'node:test';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

test('Decision Inbox shows reviewer evidence and decision consequences before and after one click', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const headSha = 'ab01234567'.repeat(4);
  const base = { roomId: 'sm', ownerKind: 'super_master', status: 'completed', bucket: 'needs_decision', verificationStatus: 'escalated' };
  const delivery = { prNumber: 497, prUrl: 'https://github.com/example-owner/work/pull/497', repo: 'example-owner/work',
    headSha, riskTier: 'L3', checksPassed: 5, checksTotal: 5, checksFailed: 0 };
  const orders = [
    { ...base, workOrderId: 'approval-summary', title: 'Production policy update', pendingHumanApproval: true, approvalStartsMerge: true,
      deliverySummary: delivery, latestReview: { verdict: 'verified', blockingFindings: [] }, detectedHighRiskActions: ['更新生产授权'] },
    { ...base, workOrderId: 'ado-approval-summary', title: 'Azure DevOps policy update', pendingHumanApproval: true, approvalStartsMerge: false,
      deliverySummary: { ...delivery, prNumber: 43, prUrl: 'https://dev.azure.com/org/project/_git/repo/pullrequest/43',
        repo: 'dev.azure.com/org/project/repo' } },
    { ...base, workOrderId: 'critic-summary', title: 'Preserve route contract', verificationAttempts: 2,
      deliverySummary: { ...delivery, prNumber: 498, prUrl: 'javascript:alert(1)', riskTier: 'L2', checksPassed: 4, checksFailed: 1 },
      latestReview: { verdict: 'rejected', findingCounts: { P1: 2 }, blockingFindings: [
        { severity: 'P1', message: '<img src=x onerror=alert(1)> PR #498: web/app.js:17; token=synthetic-secret wo_machine' },
        { severity: 'P1', message: '缺少回归测试。' },
      ] },
      verificationHistory: [{ verdict: 'verified', evidence: 'Earlier verdict.' }, { verdict: 'escalated', evidence: '**Rollback lacks a migration.**' }],
      summary: '**Delivery preview** (no release yet).', acceptanceCriteria: ['Preserve API contract.'],
      releaseStatus: { merged: { status: 'pending' }, deployed: { status: 'unconfirmed' }, hostUpdated: { status: 'not_applicable' } },
    },
    { ...base, workOrderId: 'auth-summary', title: 'Resume access', status: 'blocked',
      escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: 'Interactive login on runner-west.' } },
    { ...base, workOrderId: 'timeout-summary', title: 'Resume execution', status: 'timed_out', error: 'Timed out after 2400s on runner-west.' },
    { ...base, workOrderId: 'triage-summary', title: 'Internal recovery', bucket: 'in_flight',
      triageState: 'lead_triage_incomplete', status: 'lead_triage_incomplete', triageReason: 'runner-west is offline.' },
    { ...base, workOrderId: 'queued-summary', title: 'Dependent delivery', bucket: 'in_flight', status: 'queued_blocked',
      dependencyState: { status: 'waiting', reason: 'Waiting for PR #499 to merge.' } },
    { ...base, workOrderId: 'digest-summary', bucket: 'completed_digest', title: 'Verified delivery', deliverySummary: delivery },
  ];
  for (const width of [360, 390, 1280]) {
    await t.test(`${width}px`, async (caseTest) => {
      const mobile = width < 768;
      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
      caseTest.after(() => context.close());
      const page = await context.newPage();
      await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
      await page.route('**/api/super-master/work-orders?*', (route) => route.fulfill({
        json: { workOrders: orders, offset: 0, total: orders.length, hasMore: false },
      }));
      await page.goto(site.url);
      await page.evaluate(renderLocalState, 'idle');
      await page.evaluate(() => document.querySelector('#sm-ledger-btn').classList.remove('hidden'));
      await page.locator('#sm-ledger-btn').click();
      const card = (id) => page.locator(`[data-ledger-wo-id="${id}-summary"]`);
      const approval = card('approval');
      await approval.waitFor();
      const content = async (id, pattern) => {
        const fixture = card(id);
        const summary = fixture.locator('.inbox-decision-summary');
        assert.ok(await summary.isVisible());
        assert.match(await summary.innerText(), pattern);
        assert.equal(await fixture.locator('details[open]').count(), 0);
        assert.ok(await summary.evaluate((node) =>
          node.getBoundingClientRect().bottom <= node.parentElement.querySelector('.inbox-actions').getBoundingClientRect().top + 1));
      };
      await content('approval', /PR #497.*Commit ab01234.*L3 需审批.*CI 5\/5 通过.*最近审校：通过.*更新生产授权.*只归档/s);
      assert.equal(await approval.getByRole('link', { name: 'PR #497' }).getAttribute('href'), delivery.prUrl);
      assert.equal(await approval.getByRole('link', { name: 'Commit ab01234' }).getAttribute('href'), `https://github.com/example-owner/work/commit/${headSha}`);
      assert.ok(await approval.getByRole('button', { name: '批准合入 PR #497' }).isVisible());
      await content('ado-approval', /PR #43.*CI 5\/5 通过.*仍需在 Azure DevOps 完成合并/s);
      assert.ok(await card('ado-approval').getByRole('button', { name: '批准放行' }).isVisible());
      assert.equal(await card('ado-approval').getByRole('link', { name: 'Commit ab01234' }).getAttribute('href'),
        `https://dev.azure.com/org/project/_git/repo/commit/${headSha}`);
      await content('critic', /CI 1\/5 失败.*审校拦下 2 个 P1.*web\/app\.js:17.*需要你做什么/s);
      await content('auth', /Interactive login on runner-west.*重检会提交一次状态检查/s);
      await content('timeout', /Timed out after 2400s.*只填入草稿/s);
      const critic = card('critic');
      assert.doesNotMatch(await critic.innerText(), /synthetic-secret|wo_machine/);
      assert.equal(await critic.locator('img, [href^="javascript:"]').count(), 0);
      const toggle = critic.locator('.inbox-details > summary');
      if (mobile) await toggle.tap(); else await toggle.press('Enter');
      const details = critic.locator('.inbox-details[open]');
      await details.getByText('Rollback lacks a migration.').waitFor();
      assert.ok(await details.getByText('Delivery preview', { exact: true }).isVisible());
      assert.ok(await details.getByText('合并：待合并').isVisible());
      assert.ok(await details.locator('.inbox-latest-review .inbox-blockers').isVisible());
      assert.ok(await details.getByRole('link', { name: '提交 ab01234' }).isVisible());
      assert.equal(await details.locator('details[open]').count(), 0);
      assert.ok(await page.locator('#sm-ledger-modal').evaluate((modal) =>
        document.documentElement.scrollWidth <= innerWidth
        && [...modal.querySelectorAll('.inbox-card, .inbox-status-strip, .inbox-actions, .inbox-details')]
          .every((node) => node.scrollWidth <= node.clientWidth + 1)));
      await page.locator('#inbox-tab-in_flight').click();
      assert.match(await card('triage').innerText(), /自动排查未完成.*runner-west is offline/s);
      assert.equal(await card('triage').locator('[data-decision-action]').count(), 0);
      assert.match(await card('queued').innerText(), /Waiting for PR #499 to merge/);
      await page.locator('#inbox-tab-completed_digest').click();
      assert.ok(await card('digest').getByRole('link', { name: 'PR #497' }).isVisible());
    });
  }
});

test('Decision Inbox recheck and chat retry only use a writable Super Master', async (t) => {
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const [scenario, width] of [['send', 1280], ['queue', 375], ['continue', 375], ['fail', 375], ['unavailable', 375], ['chat', 375], ['continuation', 375]]) {
    await t.test(scenario, async (caseTest) => {
      const context = await browser.newContext({
        viewport: { width, height: 900 }, isMobile: width < 768, hasTouch: width < 768, serviceWorkers: 'block',
      });
      caseTest.after(() => context.close());
      const page = await context.newPage();
      const busy = scenario === 'queue';
      const continueRetry = scenario === 'continue';
      const continuation = scenario === 'continuation';
      const chat = scenario === 'chat' || continuation;
      const start = chat ? 'archived' : busy ? 'selected-sm' : 'chat';
      const target = busy ? 'selected-sm' : 'current-sm';
      const savedDraft = '  Existing Super Master draft.\n';
      const reworkNote = '保留公开 API，只重做存储层。';
      const order = {
        roomId: (chat || continueRetry) ? 'archived' : 'room', workOrderId: 'original', title: 'Resume original delivery',
        ...(chat ? {} : { dispatchedBySuperMasterSessionId: 'archived' }),
        ownerKind: 'super_master', status: 'failed', bucket: 'needs_decision',
        escalationMeta: { blockerCategory: continuation ? 'self_heal_exhausted' : (chat || continueRetry) ? 'host_offline_unreachable' : 'interactive_auth' },
      };
      const waitForReply = Promise.withResolvers();
      let snapshot = { sessionId: target, queuedTurns: [], queueVersion: 0 };
      let messages = [];
      const posts = [];
      const decisions = [];
      await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
      await page.route('**/api/super-master/work-orders?*', (route) => route.fulfill({
        json: { offset: 0, total: 1, hasMore: false, workOrders: [order] },
      }));
      await page.route('**/api/sessions/*/queue', (route) => route.fulfill({ json: snapshot }));
      await page.route('**/api/sessions/*/messages?*', (route) => route.fulfill({ json: { messages, hasMore: false } }));
      await page.route('**/api/super-master/work-orders/original/decision', (route) => {
        decisions.push(route.request().postDataJSON());
        return route.fulfill({ status: 403, json: {
          error: 'Original execution session is archived', continuation: { required: true, nextAction: 'create_continuation' },
        } });
      });
      await page.route('**/api/sessions/*/turns', async (route) => {
        const body = route.request().postDataJSON();
        posts.push({ path: new URL(route.request().url()).pathname, body });
        await waitForReply.promise;
        if (scenario === 'fail') return route.fulfill({ status: 503, json: { error: 'Synthetic turn rejected' } });
        snapshot = { ...snapshot, queueVersion: 1, queuedTurns: busy ? [{
          id: 'queued-recheck', clientItemId: body.clientItemId, prompt: body.prompt, attachments: [],
        }] : [] };
        if (!busy) messages = [{ messageId: 'recheck', role: 'user', content: body.prompt, createdAt: new Date().toISOString() }];
        return route.fulfill({ status: 202, json: { ...snapshot, queued: true } });
      });
      await page.goto(site.url);
      await page.evaluate(renderLocalState, 'idle');
      await page.evaluate(async ({ start, target, savedDraft, unavailable }) => {
        const app = window.uxFixture;
        const sm = { isSuperMaster: true, hostId: 'host-0', workspaceId: 'repo' };
        const unusable = [
          { sessionId: 'archived', archivedAt: '2026-12-17T00:00:00Z' },
          { sessionId: 'rolling', rolloverTargetId: 'current-sm' },
          { sessionId: 'hidden', hidden: true },
          { sessionId: 'target', targetWorkOrderId: 'work' },
          { sessionId: 'worker', workOrderId: 'work' },
          { sessionId: 'room', kind: 'room' },
          { sessionId: 'verifier', sessionRole: 'verifier' },
          { sessionId: 'watch-sm', hostId: 'host-1', dshSessionId: 'native' },
        ].map((session) => ({ ...sm, title: session.sessionId, updatedAt: '2026-12-17T00:00:00Z', ...session }));
        app.state.sessions.push(...unusable);
        if (!unavailable) app.state.sessions.push(
          { ...sm, sessionId: 'current-sm', title: 'Current Super Master', updatedAt: '2026-12-16T00:00:00Z' },
          { ...sm, sessionId: 'selected-sm', title: 'Selected Super Master', updatedAt: '2026-12-15T00:00:00Z' },
        );
        if (start !== 'chat') await app.selectSession(start);
        const draftKey = `web_agent_hub_draft:probe:${target}`;
        localStorage.setItem(draftKey, savedDraft);
        document.querySelector('#prompt-input').value = start === target ? savedDraft : 'Leave this unrelated draft alone.';
        document.querySelector('#sm-ledger-btn').classList.remove('hidden');
      }, { start, target, savedDraft, unavailable: scenario === 'unavailable' });
      await page.locator('#sm-ledger-btn').click();
      const modal = page.locator('#sm-ledger-modal');
      const card = modal.locator('[data-ledger-wo-id="original"]');
      const action = card.locator(`[data-decision-action="${continueRetry ? 'continue_retry' : (chat ? 'chat_retry' : 'recheck')}"]`);
      const composer = page.locator('#prompt-input');
      if (continuation) {
        await card.getByRole('button', { name: '写一句方向重做' }).click({ timeout: 4000 });
        await card.getByRole('textbox', { name: '决策备注或返工意见' }).fill(reworkNote);
        await card.getByRole('button', { name: '提交返工意见' }).click();
        const feedback = card.locator('.inbox-actions + .inbox-action-feedback');
        await feedback.getByRole('alert').filter({ hasText: '不会自动发送' }).waitFor({ timeout: 4000 });
        await feedback.getByRole('button', { name: '发给 Super Master 新建续跑单' }).click();
      } else await action.click({ timeout: 4000 });
      if (scenario === 'unavailable') {
        await card.getByRole('alert').filter({ hasText: '未找到可用的 Super Master' }).waitFor({ timeout: 4000 });
        assert.deepEqual(posts, []);
        assert.equal(await modal.isVisible(), true);
        assert.equal(await composer.inputValue(), 'Leave this unrelated draft alone.');
        return;
      }
      if (!chat) {
        try {
          await card.getByRole('status').filter({ hasText: continueRetry ? '正在提交继续执行' : '正在提交重检' }).waitFor({ timeout: 4000 });
          assert.equal(await action.isDisabled(), true);
          await action.dispatchEvent('click');
        } finally { waitForReply.resolve(); }
        if (scenario === 'fail') {
          await card.getByRole('alert').filter({ hasText: 'Synthetic turn rejected' }).waitFor({ timeout: 4000 });
          assert.equal(await action.isEnabled(), true);
          assert.equal(await modal.isVisible(), true);
          assert.equal(await composer.inputValue(), 'Leave this unrelated draft alone.');
        }
        assert.equal(posts.length, 1, 'one submission despite the second click');
        assert.equal(posts[0].path, `/api/sessions/${target}/turns`);
        assert.equal(posts[0].body.deliveryMode, 'queue');
        assert.match(posts[0].body.prompt, continueRetry ? /核查原执行节点及同类在线节点状态/ : /我已在执行节点完成登录/);
        assert.ok(posts[0].body.prompt.includes(`continuationOf: ${order.roomId}/original`));
        assert.ok(!posts[0].body.prompt.includes('draft'));
        if (scenario === 'fail') return;
      }
      await modal.waitFor({ state: 'hidden', timeout: 4000 });
      await page.waitForURL((url) => url.searchParams.get('session') === target, { timeout: 4000 });
      await composer.waitFor({ state: 'visible', timeout: 4000 });
      assert.equal(await composer.isEnabled(), true);
      const draftKey = `web_agent_hub_draft:probe:${target}`;
      if (chat) {
        await page.waitForFunction(() => document.activeElement?.id === 'prompt-input', null, { timeout: 4000 });
        const draft = await composer.inputValue();
        assert.ok(draft.startsWith(`${savedDraft}\n\n`), 'existing target draft is not trimmed or replaced');
        assert.match(draft, /continuationOf: archived\/original/);
        if (continuation) {
          assert.ok(draft.includes(`返工意见：${reworkNote}`));
          assert.deepEqual(decisions.map(({ action, note }) => [action, note]), [['reject_rework', reworkNote]]);
        }
        assert.equal(await page.evaluate((key) => localStorage.getItem(key), draftKey), draft);
        assert.deepEqual(posts, [], 'chat retry only drafts');
      } else {
        if (busy) await page.locator('#queue-banner').waitFor({ timeout: 4000 });
        else await page.locator('#messages').getByText(continueRetry ? /核查原执行节点及同类在线节点状态/ : /我已在执行节点完成登录/).waitFor({ timeout: 4000 });
        assert.equal(await composer.inputValue(), savedDraft);
        assert.equal(await page.evaluate((key) => localStorage.getItem(key), draftKey), savedDraft);
        if (!busy) assert.equal(await page.evaluate(() => localStorage.getItem('web_agent_hub_draft:probe:chat')),
          'Leave this unrelated draft alone.');
      }
    });
  }
});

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
            staleEligible: i === 2 || i === 3,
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
            orders[2] = { ...orders[2], staleEligible: false, humanResolvedAt: new Date().toISOString() };
            await route.fulfill({ json: { workOrders: [orders[2]], resolvedCount: 1, remainingCount: 1 } });
          });
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.locator('#sm-ledger-btn').evaluate((button) => button.classList.remove('hidden'));
          await page.locator('#sm-ledger-btn').click();
          await page.locator('#inbox-tab-completed_digest').click();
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

test('confirmed decision abandonment selects exact IDs and reconciles badges at 1280, 360 and 390px', async () => {
  const site = await serveLocalSite();
  try {
    const browser = await launchBrowser();
    try {
      for (const width of [1280, 360, 390]) {
        const mobile = width < 768;
        const context = await browser.newContext({
          viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
        });
        try {
          const page = await context.newPage();
          const initialCount = mobile ? 4 : 103;
          const orders = Array.from({ length: initialCount + 1 }, (_, index) => {
            const active = index === initialCount;
            return { workOrderId: `decision-${index}`, roomId: 'sm', title: `Decision ${index}`,
              status: active ? 'running' : 'completed', verificationStatus: active ? 'verifying' : 'escalated',
              verificationAttempts: 2, bucket: active ? 'in_flight' : 'needs_decision', decisionAbandonEligible: !active };
          });
          let allowLedger;
          let ledgerGate;
          await page.route('**/api/super-master/work-orders?*', async (route) => {
            await ledgerGate;
            const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
            const workOrders = orders.slice(offset, offset + 100);
            await route.fulfill({ json: { workOrders, offset, total: orders.length, hasMore: offset + workOrders.length < orders.length } });
          });
          const posts = [];
          await page.route('**/api/super-master/work-orders/bulk-resolve', async (route) => {
            assert.equal(route.request().method(), 'POST');
            const body = route.request().postDataJSON();
            posts.push(body);
            assert.equal(body.scope, 'needs_decision');
            assert.match(body.idempotencyKey, /^bulk_/);
            assert.equal(body.workOrderIds.length, new Set(body.workOrderIds).size);
            assert.ok(body.workOrderIds.length > 0 && body.workOrderIds.length <= 100);
            if (posts.length === 1) {
              assert.deepEqual(body.workOrderIds, ['decision-0', 'decision-1']);
              Object.assign(orders[1], { status: 'running', bucket: 'in_flight', decisionAbandonEligible: false });
              await route.fulfill({ status: 409, json: { code: 'WORK_ORDER_STILL_ACTIVE', refreshRequired: true } });
              return;
            }
            if (posts.length === 2) {
              assert.deepEqual(body.workOrderIds, ['decision-0']);
              assert.notEqual(body.idempotencyKey, posts[0].idempotencyKey);
              ledgerGate = new Promise((resolve) => { allowLedger = resolve; });
            }
            const workOrders = body.workOrderIds.map((id) => {
              const row = orders.find((order) => order.workOrderId === id);
              assert.equal(row.decisionAbandonEligible, true, id);
              Object.assign(row, { bucket: 'completed_digest', decisionAbandonEligible: false, humanResolvedAt: new Date().toISOString() });
              return row;
            });
            await route.fulfill({
              json: { workOrders, resolvedCount: workOrders.length, remainingCount: orders.filter((o) => o.decisionAbandonEligible).length },
            });
          });
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.locator('#sm-ledger-btn').evaluate((button) => button.classList.remove('hidden'));
          await page.locator('#sm-ledger-btn').click();
          const list = page.locator('#sm-ledger-list');
          const needs = page.locator('#inbox-tab-needs_decision');
          const badge = page.locator('#sm-ledger-badge');
          const count = (value) => needs.getByText(String(value), { exact: true }).waitFor();
          await count(initialCount);
          assert.equal(await badge.isVisible(), false, 'sm-ledger-badge stays hidden to avoid duplicate topbar red dot');
          assert.equal(await list.getByRole('checkbox').count(), initialCount);
          assert.doesNotMatch(await list.textContent(), /可清理 0 条/);
          const row = list.getByRole('group', { name: '待拍板批量操作' });
          assert.ok(await row.evaluate((elm) => elm.scrollWidth <= elm.clientWidth
            && document.documentElement.scrollWidth <= innerWidth
            && [...elm.querySelectorAll('button')].every((button) => button.getBoundingClientRect().height >= 36)));
          await row.getByRole('button', { name: '全选当前列表' }).click();
          assert.equal(await list.locator('input:checked').count(), initialCount);
          await row.getByRole('button', { name: '取消全选' }).click();
          assert.equal(await list.locator('input:checked').count(), 0);
          await list.getByRole('checkbox', { name: '选择工单：Decision 0', exact: true }).click();
          await list.getByRole('checkbox', { name: '选择工单：Decision 1', exact: true }).click();
          const selected = row.getByRole('button', { name: '批量放弃并关闭' });
          const clickWithConfirmation = async (button, expected, accept) => {
            let message;
            page.once('dialog', async (dialog) => {
              message = dialog.message();
              if (accept) await dialog.accept(); else await dialog.dismiss();
            });
            await (mobile ? button.tap() : button.click());
            assert.match(message, new RegExp(`${expected} 条待拍板工单`));
            assert.match(message, /非活跃.*不可恢复/);
          };
          await clickWithConfirmation(selected, 2, false);
          assert.equal(posts.length, 0);
          await clickWithConfirmation(selected, 2, true);
          await list.getByRole('status').filter({ hasText: '关闭未完成' }).waitFor();
          await count(initialCount - 1);
          assert.match(await selected.textContent(), /已选 1 条/);
          await clickWithConfirmation(selected, 1, true);
          await count(initialCount - 2);
          assert.equal(await badge.isVisible(), false, 'sm-ledger-badge stays hidden while ledger tab count updates');
          assert.equal(await list.locator('[data-ledger-wo-id="decision-0"]').count(), 0);
          allowLedger();
          const next = row.getByRole('button', { name: '批量关闭全部历史待拍板' });
          const remaining = initialCount - 2;
          await clickWithConfirmation(next, Math.min(remaining, 100), true);
          if (remaining > 100) {
            await count(remaining - 100);
            await list.getByRole('status').filter({ hasText: '可继续下一批' }).waitFor();
            await clickWithConfirmation(next, remaining - 100, true);
          }
          await count(0);
          assert.equal(await badge.isVisible(), false);
          assert.equal(await list.getByRole('checkbox').count(), 0);
          await page.locator('#inbox-tab-in_flight').click();
          assert.equal(await list.locator('[data-ledger-wo-id="decision-1"]').isVisible(), true);
          assert.equal(await list.locator(`[data-ledger-wo-id="decision-${initialCount}"]`).isVisible(), true);
          assert.equal(await list.getByRole('checkbox').count(), 0);
          console.log(`[decision-inbox-abandon] ${width}px: exact confirmed batches, active guard, and count reconciliation passed`);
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
