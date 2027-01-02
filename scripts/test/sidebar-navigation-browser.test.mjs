import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { renderLocalState, serveLocalSite } from '../ux-probe/local-site.mjs';

for (const width of [360, 1280]) {
  test(`real browser: deferred Chief handoffs refresh only the global Decision Inbox at ${width}px`, async (t) => {
    const site = await serveLocalSite(); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: width === 360 });
    const card = {
      decisionId: 'dec_chief_fixture', category: 'chief_handoff', status: 'pending',
      title: 'Send the request to Chief', sourceSessionId: 'chat', approvalId: 'apr_chh_fixture',
      options: [{ id: 'allowed-once', label: 'Approve handoff' }, { id: 'rejected', label: 'Reject handoff' }],
    };
    let decisions = [];
    let reads = 0;
    const actions = [];
    await page.route('**/api/decisions?status=all', async (route) => {
      await route.fulfill({ json: { ok: true, decisions, pendingCount: decisions.filter((item) => item.status === 'pending').length } });
      reads++;
    });
    await page.route('**/api/decisions/dec_chief_fixture/resolve', async (route) => {
      const { action, optionId } = route.request().postDataJSON();
      actions.push(optionId || action);
      const wakeStatus = action === 'retry_wake' ? 'dispatched' : (optionId === 'rejected' ? 'host_synced' : 'dispatch_failed');
      const chosenOption = card.options.find((item) => item.id === optionId) || decisions[0].chosenOption;
      const decision = { ...card, status: 'resolved', chosenOption, wakeStatus };
      decisions = [decision];
      await route.fulfill({ json: { ok: true, decision, sessionWakeStatus: wakeStatus } });
    });
    await page.goto(site.url);
    await page.evaluate(renderLocalState, 'idle');
    await page.locator('#human-decisions-btn').click();
    const drawer = page.locator('#human-decisions-drawer-backdrop');
    await drawer.getByText('当前没有待你拍板的事项').waitFor();
    const badge = page.locator('#human-decisions-badge');
    const deliver = (event) => page.evaluate((env) => window.uxFixture.handleHubEvent(env), event);

    await t.test('legacy source event never opens an inline confirmation', async () => {
      const approval = page.locator('#approval-banner');
      await deliver({ type: 'turn.approval_request', sessionId: 'chat', turnId: 'voice-turn',
        payload: { approvalId: 'apr_chh_fixture', title: 'Legacy deferred banner' } });
      assert.equal(await approval.isVisible(), false);
      assert.equal(await page.evaluate(() => window.uxFixture.state.sessionAttention.has('chat')), false);
      await deliver({ type: 'turn.approval_request', sessionId: 'chat', turnId: 'normal-turn',
        payload: { approvalId: 'apr_normal', toolName: 'handoff_to_chief', title: 'Normal approval' } });
      assert.equal(await approval.isVisible(), true);
      await deliver({ type: 'turn.approval_decision', sessionId: 'chat', turnId: 'normal-turn',
        payload: { approvalId: 'apr_normal', decision: 'allowed-once' } });
      assert.equal(await approval.isVisible(), false);
    });

    await t.test('member event refreshes the open drawer and badge without the source session', async () => {
      await page.evaluate(() => { window.uxFixture.state.activeSessionId = 'watch'; });
      const before = reads;
      decisions = [card];
      await deliver({ type: 'decision.inbox.changed', payload: {} });
      await drawer.getByText(card.title).waitFor({ timeout: 2500 });
      assert.ok(reads > before);
      assert.equal(await badge.isVisible(), true);
      assert.equal(await badge.textContent(), '1');
      assert.equal(await drawer.getByRole('button', { name: 'Approve handoff' }).isVisible(), true);
      assert.equal(await drawer.getByRole('button', { name: 'Reject handoff' }).isVisible(), true);
      decisions = [];
      await deliver({ type: 'decision.inbox.changed', payload: {} });
      await badge.waitFor({ state: 'hidden', timeout: 2500 });
      assert.equal(await drawer.getByText(card.title).count(), 0);
    });

    await t.test('Inbox actions approve, retry Chief, and reject without using the source chat', async () => {
      const setPending = async () => {
        decisions = [card];
        await deliver({ type: 'decision.inbox.changed', payload: {} });
        await badge.waitFor({ timeout: 2500 });
      };
      await setPending();
      await drawer.getByRole('button', { name: 'Approve handoff' }).click();
      await badge.waitFor({ state: 'hidden', timeout: 2500 });
      const handled = drawer.getByRole('tab', { name: /已处理/ });
      await handled.click();
      await drawer.getByRole('button', { name: '重试派发 Chief' }).click();
      await drawer.getByText('已重新唤醒 Chief', { exact: true }).waitFor();

      await setPending();
      await drawer.getByRole('tab', { name: /待处理/ }).click();
      await drawer.getByRole('button', { name: 'Reject handoff' }).click();
      await badge.waitFor({ state: 'hidden', timeout: 2500 });
      await drawer.getByText('已提交决策：Reject handoff', { exact: true }).waitFor();
      assert.deepEqual(actions, ['allowed-once', 'retry_wake', 'rejected']);
      assert.equal(await page.locator('#approval-banner').isVisible(), false);
    });
  });
}

for (const width of [360, 1280]) {
  test(`real browser: Global Decision Inbox runs in-place work-order recheck/rework/resolve without duplicate topbar red badges at ${width}px (#1335, #1338)`, async (t) => {
    const site = await serveLocalSite(); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width === 360 });
    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`); });
    page.on('requestfailed', (req) => { if (req.failure()?.errorText !== 'net::ERR_ABORTED') errors.push(`requestfailed: ${req.url()}`); });
    page.on('response', (res) => { if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`); });

    const turnPosts = [];
    const decisionPosts = [];
    let decisions = [
      {
        decisionId: 'wo_att_auth_1319',
        workOrderId: 'wo_auth_1319',
        status: 'pending',
        category: 'other',
        title: '[自治改派] feat(stackchan): add dual-mic DOA telemetry',
        summary: '新增双麦 DOA 遥测与语音/视觉转头仲裁能力，并把固件清单溯源写入缓存。',
        sourceSessionId: 'chief',
        sourceSessionTitle: 'Chief',
        decisionBrief: {
          decisionKind: 'auth_or_credential',
          badgeLabel: '需要认证',
          whatHappened: '执行遇到了需要人工完成的登录或凭据验证。',
          whyNeedYou: '受控 GitHub OAuth 缺少 workflow scope，推送 workflow 被拒。',
          whatToDo: '在可信的宿主机界面完成认证，再提交重检；不要在聊天中发送凭据。',
          recommendedAction: 'recheck',
        },
        readOnlyActions: false,
        options: [],
        actionTarget: {
          kind: 'work_order_decision',
          roomId: 'chief',
          workOrderId: 'wo_auth_1319',
          recheckSessionId: 'chief',
          projectRepo: 'cloga/web-agent-hub',
          title: '[自治改派] feat(stackchan): add dual-mic DOA telemetry',
          expectedUpdatedAt: '2026-12-30T12:00:00.000Z',
          expectedDecisionVersion: 0,
          decisionKind: 'auth_or_credential',
          recommendedAction: 'recheck',
          canApprove: false,
          canRework: false,
          canResolve: true,
          canRecheck: true,
          canChatRetry: false,
        },
      },
      {
        decisionId: 'wo_att_cb_1',
        workOrderId: 'wo_cb_1',
        status: 'pending',
        category: 'other',
        title: 'Fix audio buffer race',
        summary: '重构音频缓冲队列，避免并发写入导致丢帧。',
        sourceSessionId: 'chief',
        sourceSessionTitle: 'Chief',
        decisionBrief: {
          decisionKind: 'circuit_breaker',
          badgeLabel: '自动恢复已暂停',
          whatHappened: '最近一轮审校拦下 1 个 P1，自动返工已暂停。',
          whyNeedYou: '首要阻塞：缓冲区边界竞态未覆盖。',
          whatToDo: '决定要修哪一处并提交返工意见；若不继续，关闭记录。',
          recommendedAction: 'reject_rework',
        },
        readOnlyActions: false,
        options: [],
        actionTarget: {
          kind: 'work_order_decision',
          roomId: 'chief',
          workOrderId: 'wo_cb_1',
          recheckSessionId: 'chief',
          title: 'Fix audio buffer race',
          expectedUpdatedAt: '2026-12-30T12:05:00.000Z',
          expectedDecisionVersion: 0,
          decisionKind: 'circuit_breaker',
          recommendedAction: 'reject_rework',
          canApprove: false,
          canRework: true,
          canResolve: true,
          canRecheck: false,
          canChatRetry: false,
        },
      },
    ];

    await page.route('**/api/decisions?status=all', (route) => route.fulfill({
      json: { ok: true, pendingCount: decisions.filter((d) => d.status === 'pending').length, decisions },
    }));
    await page.route('**/api/sessions/chief/turns', (route) => {
      const body = route.request().postDataJSON();
      turnPosts.push(body);
      return route.fulfill({ json: { queued: true, sessionId: 'chief', queuedTurns: [], queueVersion: 2 } });
    });
    await page.route('**/api/super-master/work-orders/*/decision', (route) => {
      const woId = new URL(route.request().url()).pathname.split('/')[4];
      const body = route.request().postDataJSON();
      decisionPosts.push({ woId, body });
      decisions = decisions.filter((d) => d.workOrderId !== woId);
      return route.fulfill({ json: { ok: true, workOrder: { roomId: 'chief', workOrderId: woId, bucket: 'completed_digest', humanResolvedAt: '2026-12-30T12:15:00.000Z' } } });
    });

    await page.goto(site.url);
    await page.evaluate(renderLocalState, 'idle');
    await page.evaluate(() => {
      const { state } = window.uxFixture;
      state.sessions.push({ sessionId: 'chief', hostId: 'host-0', isSuperMaster: true, title: 'Chief', updatedAt: '2026-12-30T12:00:00Z' });
    });
    await page.evaluate(() => window.HumanDecisionsUi.refresh());
    await page.locator('#human-decisions-badge').getByText('2', { exact: true }).waitFor();
    assert.equal(await page.locator('#sm-ledger-badge').isVisible(), false, 'sm-ledger-badge must not duplicate red dot');

    await page.locator('#human-decisions-btn').click();
    const drawer = page.locator('#human-decisions-drawer-backdrop');
    const authCard = drawer.locator('[data-decision-id="wo_att_auth_1319"]');
    await authCard.getByText('需要认证', { exact: true }).waitFor();
    await authCard.getByText(/workflow scope/).waitFor();
    await authCard.getByText(/双麦 DOA 遥测/).waitFor();

    // In-place recheck keeps user on 'chat' session without navigating away
    await authCard.getByRole('button', { name: '我已完成登录，重检' }).click();
    await drawer.getByText(/已提交重检.*无需切回会话/).waitFor();
    assert.equal(turnPosts.length, 1);
    assert.match(turnPosts[0].prompt, /continuationOf: chief\/wo_auth_1319/);
    assert.equal(await page.evaluate(() => window.uxFixture.state.activeSessionId), 'chat', 'recheck must not redirect away from current chat');
    assert.equal(await authCard.locator('[data-action="wo-recheck"]').isDisabled(), true);

    // Inline rework opens textarea with 16px mobile font, zero overflow, and submits reject_rework
    const cbCard = drawer.locator('[data-decision-id="wo_att_cb_1"]');
    await cbCard.getByRole('button', { name: '写一句方向重做' }).click();
    const textarea = cbCard.locator('[data-hd-rework-input="wo_att_cb_1"]');
    await textarea.waitFor({ state: 'visible' });
    const metrics = await page.evaluate(() => {
      const box = document.querySelector('#human-decisions-drawer-backdrop .hd-drawer');
      const input = document.querySelector('[data-hd-rework-input="wo_att_cb_1"]');
      const buttons = [...document.querySelectorAll('#human-decisions-drawer-backdrop .hd-btn')];
      return {
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        drawerOverflow: box.scrollWidth > box.clientWidth + 1,
        fontSize: parseFloat(getComputedStyle(input).fontSize),
        minBtnHeight: Math.min(...buttons.map((b) => b.getBoundingClientRect().height)),
      };
    });
    assert.equal(metrics.docOverflow, false, `${width}px document must not overflow horizontally`);
    assert.equal(metrics.drawerOverflow, false, `${width}px drawer must not overflow horizontally`);
    if (width <= 768) {
      assert.ok(metrics.fontSize >= 16, `360px rework textarea must be >= 16px (got ${metrics.fontSize})`);
      assert.ok(metrics.minBtnHeight >= 36, `360px decision buttons must be >= 36px tall (got ${metrics.minBtnHeight})`);
    }
    await textarea.fill('加锁并补并发回归测试');
    await cbCard.getByRole('button', { name: '提交返工意见' }).click();
    await page.locator('#human-decisions-badge').getByText('1', { exact: true }).waitFor();

    // Ignore / resolve clears the remaining card and hides the global badge
    await authCard.getByRole('button', { name: '暂不配置，忽略' }).click();
    await page.locator('#human-decisions-badge').waitFor({ state: 'hidden' });
    assert.deepEqual(decisionPosts.map((p) => [p.woId, p.body.action]), [
      ['wo_cb_1', 'reject_rework'],
      ['wo_auth_1319', 'resolve'],
    ]);
    assert.deepEqual(errors, []);
  });
}

for (const width of [360, 1280]) {
  test(`real browser: Decision Inbox timestamps, earlier-page work-order jump with collapsed activity expansion, and work-order detail at ${width}px (#1341)`, async (t) => {
    const site = await serveLocalSite(); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width === 360 });
    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`); });
    page.on('requestfailed', (req) => { if (req.failure()?.errorText !== 'net::ERR_ABORTED') errors.push(`requestfailed: ${req.url()}`); });
    page.on('response', (res) => { if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`); });

    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 8 * 60_000).toISOString();
    const staleIso = new Date(nowMs - 4 * 86_400_000).toISOString();
    const decisions = [
      {
        decisionId: 'wo_att_jump_1341',
        workOrderId: 'wo_jump_1341',
        status: 'pending',
        category: 'other',
        title: '双麦 DOA 遥测与视线仲裁',
        summary: '新增双麦 DOA 遥测与语音/视觉转头仲裁能力，并把固件清单溯源写入缓存。',
        projectRepo: 'cloga/web-agent-hub',
        targetHostLabel: 'desktop-corp',
        sourceSessionId: 'chief',
        sourceSessionTitle: 'Chief',
        sourceMessageId: 'm_user_old_doa',
        sourceTurnId: 't_old_doa',
        createdAt: recentIso,
        updatedAt: recentIso,
        decisionBrief: {
          decisionKind: 'manual_review',
          badgeLabel: '需要人工复核',
          whatHappened: '任务在现有自动恢复范围内未能完成，需要人工复核。',
          whyNeedYou: 'doa-telemetry.test.mjs 断言失败：期望 HPF 截止频率 300Hz。',
          whatToDo: '查看工单详情后说明下一轮修改方向，或直接关闭。',
          recommendedAction: 'reject_rework',
        },
        readOnlyActions: false,
        options: [],
        actionTarget: {
          kind: 'work_order_decision',
          roomId: 'chief',
          workOrderId: 'wo_jump_1341',
          recheckSessionId: 'chief',
          projectRepo: 'cloga/web-agent-hub',
          title: '双麦 DOA 遥测与视线仲裁',
          expectedUpdatedAt: recentIso,
          expectedDecisionVersion: 0,
          decisionKind: 'manual_review',
          recommendedAction: 'reject_rework',
          canRework: true,
          canResolve: true,
        },
      },
      {
        decisionId: 'dec_stale_1341',
        status: 'pending',
        category: 'design_choice',
        title: '确认离线签名公钥轮换策略',
        summary: '请确认是否同时内置新旧两把 Ed25519 公钥用于平滑过渡。',
        sourceSessionId: 'chat',
        sourceSessionTitle: '架构讨论',
        createdAt: staleIso,
        updatedAt: staleIso,
        options: [{ id: 'dual', label: '双公钥过渡', style: 'primary' }],
      },
      {
        decisionId: 'wo_att_cont_1346',
        workOrderId: 'wo_cont_1346',
        status: 'pending',
        category: 'other',
        title: '开放式角色扮演沙盒方案 A (MVP)',
        summary: '基于已推送分支收尾上线并补齐部署证据。',
        projectRepo: 'cloga/web-agent-hub',
        targetHostLabel: 'home-mama-copilot',
        sourceSessionId: 'chief',
        sourceSessionTitle: 'Chief',
        createdAt: recentIso,
        updatedAt: recentIso,
        decisionBrief: {
          decisionKind: 'timeout_retry',
          badgeLabel: '执行中断 · 待重派',
          whatHappened: '执行在完成前中断，需要检查当前进度。',
          whyNeedYou: '原交接提交来源及生产部署证据缺失。',
          whatToDo: '点击「一键继续」直接核对已有交付并续跑；如需拆单可点「去聊天重派/拆单」，不再需要则关闭。',
          recommendedAction: 'chat_retry',
        },
        readOnlyActions: false,
        options: [],
        actionTarget: {
          kind: 'work_order_decision',
          roomId: 'chief',
          workOrderId: 'wo_cont_1346',
          recheckSessionId: 'chief',
          projectRepo: 'cloga/web-agent-hub',
          title: '开放式角色扮演沙盒方案 A (MVP)',
          expectedUpdatedAt: recentIso,
          expectedDecisionVersion: 0,
          decisionKind: 'timeout_retry',
          recommendedAction: 'chat_retry',
          canContinue: true,
          canChatRetry: true,
          canResolve: false,
        },
      },
    ];

    const pageRequests = [];
    const continueTurnPosts = [];
    const chiefSession = { sessionId: 'chief', hostId: 'host-0', isSuperMaster: true, title: 'Chief', updatedAt: recentIso };
    const workOrderRecord = {
      workOrderId: 'wo_jump_1341',
      roomId: 'chief',
      ownerKind: 'super_master',
      title: '双麦 DOA 遥测与视线仲裁',
      status: 'failed',
      bucket: 'needs_decision',
      createdAt: recentIso,
      updatedAt: recentIso,
    };

    await page.route('**/api/decisions?status=all', (route) => route.fulfill({
      json: { ok: true, pendingCount: decisions.length, decisions },
    }));
    await page.route('**/api/sessions/chief/messages**', (route) => {
      const url = new URL(route.request().url());
      const before = url.searchParams.get('before') || '';
      pageRequests.push(before || 'latest');
      if (!before) {
        return route.fulfill({
          json: {
            session: chiefSession,
            messages: [
              { messageId: 'm_latest_u', turnId: 't_latest', role: 'user', content: '最新一轮对话', createdAt: recentIso },
              { messageId: 'm_latest_a', turnId: 't_latest', role: 'assistant', content: '最新回复内容', createdAt: recentIso },
            ],
            hasMore: true,
            nextBeforeCursor: 'cursor_page_1',
          },
        });
      }
      return route.fulfill({
        json: {
          session: chiefSession,
          messages: [
            { messageId: 'm_user_old_doa', turnId: 't_old_doa', role: 'user', content: '帮我派单做 DOA 遥测', createdAt: staleIso },
            { messageId: 'm_wo_other', turnId: 't_old_doa', role: 'system', content: '前置工单', createdAt: staleIso, workOrderMeta: { workOrderId: 'wo_sibling_1', title: '前置工单', status: 'completed' } },
            { messageId: 'm_wo_target', turnId: 't_old_doa', role: 'system', content: '双麦 DOA 遥测与视线仲裁', createdAt: staleIso, workOrderMeta: { workOrderId: 'wo_jump_1341', title: '双麦 DOA 遥测与视线仲裁', status: 'failed' } },
          ],
          hasMore: false,
          nextBeforeCursor: null,
        },
      });
    });
    await page.route('**/api/sessions/chief/queue', (route) => route.fulfill({
      json: { sessionId: 'chief', queuedTurns: [], queueVersion: 1 },
    }));
    await page.route('**/api/sessions/chief/turns', (route) => {
      continueTurnPosts.push(route.request().postDataJSON());
      return route.fulfill({ json: { queued: true, sessionId: 'chief', queuedTurns: [], queueVersion: 2 } });
    });
    await page.route('**/api/super-master/work-orders**', (route) => route.fulfill({
      json: { workOrders: [workOrderRecord], offset: 0, total: 1, hasMore: false },
    }));
    await page.route('**/api/pubsub/negotiate', (route) => route.fulfill({ json: { mode: 'polling' } }));
    await page.route('**/api/super-master/pr-metrics**', (route) => route.fulfill({ json: { ok: true, windowHours: 24, summary: {} } }));
    await page.route('**/api/super-master/policy', (route) => route.fulfill({
      json: { policy: { delegationMode: 'prefer_delegate', verificationMode: 'light', actionRules: {}, customGuards: [] }, actions: [] },
    }));

    await page.goto(site.url);
    await page.evaluate(renderLocalState, 'idle');
    await page.evaluate((chief) => { window.uxFixture.state.sessions.push(chief); }, chiefSession);
    await page.evaluate(() => window.HumanDecisionsUi.refresh());
    await page.locator('#human-decisions-badge').getByText('3', { exact: true }).waitFor();

    await page.locator('#human-decisions-btn').click();
    const drawer = page.locator('#human-decisions-drawer-backdrop');
    const woCard = drawer.locator('[data-decision-id="wo_att_jump_1341"]');
    const staleCard = drawer.locator('[data-decision-id="dec_stale_1341"]');
    const contCard = drawer.locator('[data-decision-id="wo_att_cont_1346"]');
    await woCard.locator('.hd-card-context').getByText(/cloga\/web-agent-hub.*desktop-corp/).waitFor();
    await woCard.locator('.hd-card-time').getByText(/分钟前/).waitFor();
    await staleCard.locator('.hd-card-time.is-stale').getByText(/较早.*4天前/).waitFor();

    // 0. Click primary 一键继续 on retryable interrupted card -> queues turn in place without leaving current chat
    const contBtn = contCard.locator('[data-action="wo-continue"]');
    await contBtn.scrollIntoViewIfNeeded();
    await contBtn.getByText('一键继续', { exact: true }).waitFor();
    if (process.env.DECISION_SCREENSHOT_DIR) {
      await mkdir(process.env.DECISION_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.DECISION_SCREENSHOT_DIR, `continue-before-${width}.png`) });
    }
    await contBtn.click();
    await drawer.getByText(/已提交继续.*Chief.*无需切回会话/).waitFor();
    assert.equal(continueTurnPosts.length, 1);
    assert.equal(continueTurnPosts[0].deliveryMode, 'queue');
    assert.match(continueTurnPosts[0].prompt, /continuationOf: chief\/wo_cont_1346/);
    assert.equal(await contBtn.isDisabled(), true);
    assert.equal(await page.evaluate(() => window.uxFixture.state.activeSessionId), 'chat', 'one-click continue must stay in current chat');
    if (process.env.DECISION_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.DECISION_SCREENSHOT_DIR, `continue-after-${width}.png`) });
    }

    const layoutOk = await page.evaluate(() => {
      const box = document.querySelector('#human-decisions-drawer-backdrop .hd-drawer');
      return document.documentElement.scrollWidth <= window.innerWidth + 1 && box.scrollWidth <= box.clientWidth + 1;
    });
    assert.equal(layoutOk, true, `${width}px Decision Inbox drawer with timestamps must not overflow`);
    if (process.env.DECISION_SCREENSHOT_DIR) {
      await mkdir(process.env.DECISION_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.DECISION_SCREENSHOT_DIR, `decision-inbox-${width}.png`) });
    }

    // 1. Click 跳回原会话 -> switches to chief, auto-loads earlier page, expands collapsed .dispatch-activity, and flashes target dispatch-notice-row
    await woCard.getByRole('button', { name: '跳回原会话' }).click();
    const targetNotice = page.locator('.dispatch-notice-row[data-work-order-id="wo_jump_1341"]');
    await targetNotice.waitFor({ state: 'visible', timeout: 6000 });
    assert.deepEqual(pageRequests, ['latest', 'cursor_page_1'], 'must automatically backfill earlier message page to reach target work-order notice');
    const jumpedState = await targetNotice.evaluate((el) => ({
      flashed: el.classList.contains('turn-jump-flash'),
      groupOpen: el.closest('.dispatch-activity') ? el.closest('.dispatch-activity').open : true,
    }));
    assert.equal(jumpedState.groupOpen, true, 'collapsed dispatch-activity group must open automatically');
    assert.equal(jumpedState.flashed, true, 'target work-order notice must receive turn-jump-flash highlight');
    assert.equal(await page.locator('#turn-rail-preview').getByText(/未在最近历史中找到/).count(), 0, 'successful earlier-page jump must not show missing-anchor toast');
    if (process.env.DECISION_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.DECISION_SCREENSHOT_DIR, `decision-jumped-${width}.png`) });
    }

    // 2. Reopen drawer and click 工单详情 -> opens Super Master ledger modal focused on wo_jump_1341
    await page.locator('#human-decisions-btn').click();
    await woCard.locator('[data-action="open-work-order-detail"]').click();
    await page.locator('#sm-ledger-modal:not(.hidden)').waitFor({ timeout: 5000 });
    await page.locator('#sm-ledger-modal [data-ledger-wo-id="wo_jump_1341"]').waitFor({ timeout: 5000 });
    assert.deepEqual(errors, []);
  });
}

for (const width of [360, 1280]) {
  test(`real browser: Decision Inbox renders merged-PR hints, collapsible evidence, filter pills, and safe two-step bulk cleanup at ${width}px (#1349)`, async (t) => {
    const site = await serveLocalSite(); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width === 360 });
    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`); });
    page.on('requestfailed', (req) => { if (req.failure()?.errorText !== 'net::ERR_ABORTED') errors.push(`requestfailed: ${req.url()}`); });
    page.on('response', (res) => { if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`); });

    const nowMs = Date.now();
    const freshIso = new Date(nowMs - 6 * 60_000).toISOString();
    const staleIso = new Date(nowMs - 4 * 86_400_000).toISOString();
    const fullSha = 'abcdef1234567890abcdef1234567890abcdef12';
    const closedPosts = [];
    let decisions = [
      {
        decisionId: 'wo_att_ev_1349',
        workOrderId: 'wo_ev_1349',
        status: 'pending',
        category: 'other',
        title: 'feat(stackchan): add dual-mic DOA telemetry (#1319)',
        titleTags: ['自治改派'],
        summary: '新增双麦 DOA 遥测与视线仲裁。',
        projectRepo: 'cloga/web-agent-hub',
        targetHostLabel: 'desktop-corp',
        sourceSessionId: 'chief',
        sourceSessionTitle: 'Chief',
        createdAt: freshIso,
        updatedAt: freshIso,
        relatedMergedPr: { issueNumber: 1319, prNumber: 1334, prUrl: 'https://github.com/cloga/web-agent-hub/pull/1334', workOrderId: 'wo_m_1334' },
        evidenceLines: ['[P0] Missing auth check on /control/doa', '节点 desktop-corp：doa-telemetry.test.mjs 断言失败'],
        decisionBrief: {
          decisionKind: 'circuit_breaker',
          badgeLabel: '自动恢复已暂停',
          whatHappened: '审校拦下 1 个 P0，自动返工已暂停。',
          whyNeedYou: '连续两轮复核未通过。',
          whatToDo: '查看报错与验收证据后决定修改或关闭。',
          recommendedAction: 'reject_rework',
        },
        readOnlyActions: false,
        options: [],
        actionTarget: {
          kind: 'work_order_decision',
          roomId: 'chief',
          workOrderId: 'wo_ev_1349',
          recheckSessionId: 'chief',
          expectedUpdatedAt: freshIso,
          expectedDecisionVersion: 0,
          decisionKind: 'circuit_breaker',
          canRework: true,
          canResolve: true,
        },
      },
      {
        decisionId: 'dec_stale_1349',
        status: 'pending',
        category: 'design_choice',
        title: '确认离线签名公钥轮换周期',
        summary: '请确认双公钥过渡期长度。',
        sourceSessionId: 'chat',
        sourceSessionTitle: '架构讨论',
        createdAt: staleIso,
        updatedAt: staleIso,
        options: [{ id: '30d', label: '30 天过渡', style: 'primary' }],
      },
      {
        decisionId: 'wo_l3_keep_1349',
        workOrderId: 'wo_l3_keep',
        status: 'pending',
        category: 'l3_merge',
        title: 'L3 合并确认：PR #1299',
        summary: '受保护路径需主人拍板。',
        sourceSessionId: 'chief',
        prNumber: 1299,
        prUrl: 'https://github.com/cloga/web-agent-hub/pull/1299',
        headSha: fullSha,
        createdAt: staleIso,
        updatedAt: staleIso,
        options: [{ id: 'approve', label: '批准合并 (绑定 SHA)', style: 'primary' }],
        actionTarget: {
          kind: 'work_order_l3',
          roomId: 'chief',
          workOrderId: 'wo_l3_keep',
          headSha: fullSha,
          expectedUpdatedAt: staleIso,
          expectedDecisionVersion: 0,
        },
      },
    ];

    await page.route('**/api/decisions?status=all', (route) => route.fulfill({
      json: { ok: true, pendingCount: decisions.filter((d) => d.status === 'pending').length, decisions },
    }));
    await page.route('**/api/super-master/work-orders/wo_ev_1349/decision', (route) => {
      closedPosts.push({ kind: 'wo', body: route.request().postDataJSON() });
      decisions = decisions.filter((d) => d.workOrderId !== 'wo_ev_1349');
      return route.fulfill({ json: { ok: true, workOrder: { roomId: 'chief', workOrderId: 'wo_ev_1349', humanResolvedAt: freshIso } } });
    });
    await page.route('**/api/decisions/dec_stale_1349/resolve', (route) => {
      closedPosts.push({ kind: 'dec', body: route.request().postDataJSON() });
      decisions = decisions.map((d) => (d.decisionId === 'dec_stale_1349' ? { ...d, status: 'dismissed' } : d));
      return route.fulfill({ json: { ok: true, decision: decisions.find((d) => d.decisionId === 'dec_stale_1349') } });
    });

    await page.goto(site.url);
    await page.evaluate(renderLocalState, 'idle');
    await page.evaluate(() => window.HumanDecisionsUi.refresh());
    await page.locator('#human-decisions-badge').getByText('3', { exact: true }).waitFor();

    await page.locator('#human-decisions-btn').click();
    const drawer = page.locator('#human-decisions-drawer-backdrop');
    const evCard = drawer.locator('[data-decision-id="wo_att_ev_1349"]');
    await evCard.locator('.hd-merged-hint').getByText(/Issue #1319.*PR #1334/).waitFor();
    await evCard.locator('.hd-chip-tag').getByText('自治改派', { exact: true }).waitFor();
    await evCard.locator('.hd-evidence-summary').click();
    await evCard.locator('.hd-evidence-list').getByText(/Missing auth check/).waitFor();

    const overflowBefore = await page.evaluate(() => {
      const box = document.querySelector('#human-decisions-drawer-backdrop .hd-drawer');
      return document.documentElement.scrollWidth > window.innerWidth + 1 || box.scrollWidth > box.clientWidth + 1;
    });
    assert.equal(overflowBefore, false, `${width}px drawer with filter bar, merged hint, and expanded evidence must not overflow`);
    if (process.env.DECISION_SCREENSHOT_DIR) {
      await mkdir(process.env.DECISION_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.DECISION_SCREENSHOT_DIR, `slice3-expanded-${width}.png`) });
    }

    // Filter pill narrows to 已有合入 (1), then back to 全部
    await drawer.locator('[data-hd-filter="merged"]').click();
    assert.equal(await drawer.locator('.hd-card').count(), 1);
    await drawer.locator('[data-hd-filter="all"]').click();
    assert.equal(await drawer.locator('.hd-card').count(), 3);

    // Two-step bulk cleanup closes the 2 eligible cards and strictly preserves the L3 merge card
    await drawer.locator('[data-action="hd-bulk-cleanup"]').click();
    await drawer.locator('.hd-bulk-confirm').waitFor({ state: 'visible' });
    if (process.env.DECISION_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.DECISION_SCREENSHOT_DIR, `slice3-confirm-${width}.png`) });
    }
    await drawer.locator('[data-action="hd-bulk-cleanup-confirm"]').click();
    await page.locator('#human-decisions-badge').getByText('1', { exact: true }).waitFor();
    await drawer.getByText(/已关闭 2 条/).waitFor();
    assert.equal(await drawer.locator('[data-decision-id="wo_l3_keep_1349"]').count(), 1, 'L3 merge approval must survive bulk cleanup');
    assert.equal(closedPosts.length, 2);
    assert.deepEqual(errors, []);
  });
}

for (const width of [360, 1280]) {
  test(`real browser: Decision Inbox jump-to-source-session switches sessions and recovers on missing session at ${width}px (#1290)`, async (t) => {
    const site = await serveLocalSite(); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: width === 360 });
    const errors = [];
    let allowDeleted404 = false;
    let allowNetworkFailure = false;
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (allowDeleted404 && text.includes('404 (Not Found)')) return;
      if (allowNetworkFailure && text.includes('Failed to load resource: net::ERR_FAILED')) return;
      errors.push(`console.error: ${text}`);
    });
    page.on('requestfailed', (req) => {
      if (req.failure()?.errorText === 'net::ERR_ABORTED') return;
      if (allowNetworkFailure && req.url().includes('/messages') && req.failure()?.errorText === 'net::ERR_FAILED') return;
      errors.push(`requestfailed: ${req.failure()?.errorText} ${req.url()}`);
    });
    page.on('response', (res) => {
      const url = new URL(res.url());
      const isAllowlistedDeletedSession = allowDeleted404 && res.status() === 404 && url.pathname === '/api/sessions/s_deleted_origin/messages';
      if (res.status() >= 400 && !isAllowlistedDeletedSession) errors.push(`http ${res.status()}: ${res.url()}`);
    });
    const messageFetches = [];
    const executionLink = {
      sessionId: 'chat', title: 'Target execution', hostId: 'host-0', hostName: 'Probe DSH',
      workOrderId: 'wo_dispatch', href: '/?session=chat',
    };
    const remoteLink = {
      sessionId: 's_remote_origin', title: 'Remote execution', hostId: `host-${'remote'.repeat(12)}`,
      workOrderId: `wo_${'continued'.repeat(12)}`, href: '/?session=s_remote_origin',
    };
    const decisions = [
      {
        decisionId: 'dec_jump_known',
        category: 'host_action',
        status: 'resolved',
        title: '跨机执行 · home-dell-7400-copilot',
        summary: 'Known source session jump',
        sourceSessionId: 'chat',
        sourceTurnId: 't_target_chat',
        sourceSessionTitle: 'UX probe chat',
        chosenOption: { id: 'allowed-once', label: '批准执行' },
        wakeStatus: 'approval_dispatched',
        dispatchedSessions: [executionLink, remoteLink],
      },
      {
        decisionId: 'dec_jump_unloaded',
        category: 'host_action',
        status: 'resolved',
        title: '跨机执行 · remote unloaded session',
        summary: 'Unloaded source session jump',
        sourceSessionId: 's_remote_origin',
        sourceSessionTitle: 'Remote Origin',
        chosenOption: { id: 'allowed-once', label: '批准执行' },
        wakeStatus: 'approval_dispatched',
      },
      {
        decisionId: 'dec_jump_missing',
        category: 'host_action',
        status: 'resolved',
        title: '跨机执行 · deleted session',
        summary: 'Deleted source session jump',
        sourceSessionId: 's_deleted_origin',
        sourceSessionTitle: 'Deleted Origin',
        chosenOption: { id: 'allowed-once', label: '批准执行' },
        wakeStatus: 'approval_dispatched',
      },
    ];
    await page.route('**/api/decisions?status=all', async (route) => {
      await route.fulfill({ json: { ok: true, decisions, pendingCount: 0 } });
    });
    await page.route('**/api/pubsub/negotiate**', async (route) => {
      await route.fulfill({ json: { mode: 'polling' } });
    });
    await page.route('**/api/games**', async (route) => {
      await route.fulfill({ json: { games: [] } });
    });
    await page.route('**/api/sessions/*/queue**', async (route) => {
      const sid = new URL(route.request().url()).pathname.split('/')[3];
      await route.fulfill({ json: { sessionId: sid, queuedTurns: [], queueVersion: 1 } });
    });
    await page.route('**/api/sessions', async (route) => {
      await route.fulfill({
        json: {
          sessions: [
            { sessionId: 'chat', hostId: 'host-0', workspaceId: 'repo', title: 'UX probe chat', updatedAt: '2026-12-01T00:00:00Z' },
            { sessionId: 'watch', hostId: 'host-1', dshSessionId: 'native', title: 'Readonly chat', updatedAt: '2026-12-01T00:00:00Z' },
          ],
          favorites: { memberId: 'probe', revision: 0, items: [] },
        },
      });
    });
    let failNetworkAll = false;
    await page.route('**/api/sessions/*/messages**', async (route) => {
      const sid = new URL(route.request().url()).pathname.split('/')[3];
      messageFetches.push(sid);
      if (failNetworkAll) {
        await route.abort('failed');
        return;
      }
      if (sid === 's_deleted_origin') {
        await route.fulfill({ status: 404, json: { error: 'Session not found' } });
        return;
      }
      if (sid === 's_remote_origin') {
        await route.fulfill({
          json: {
            session: { sessionId: 's_remote_origin', hostId: 'host-0', workspaceId: 'repo', title: 'Remote Origin', updatedAt: '2026-12-02T00:00:00Z' },
            messages: [{ messageId: 'm_rem', role: 'assistant', content: 'Loaded remote origin', createdAt: '2026-12-02T00:00:00Z' }],
            hasMore: false,
          },
        });
        return;
      }
      const title = sid === 'watch' ? 'Readonly chat' : 'UX probe chat';
      await route.fulfill({
        json: {
          session: { sessionId: sid, hostId: sid === 'watch' ? 'host-1' : 'host-0', workspaceId: 'repo', title, updatedAt: '2026-12-01T00:00:00Z' },
          messages: [{ messageId: `m_${sid}`, role: 'assistant', turnId: sid === 'chat' ? 't_target_chat' : 't_watch', content: `Hello from ${sid}`, createdAt: '2026-12-01T00:00:00Z' }],
          hasMore: false,
        },
      });
    });

    await page.goto(site.url);
    await page.evaluate(renderLocalState, 'readonly');
    assert.equal(await page.evaluate(() => window.uxFixture.state.activeSessionId), 'watch');

    const drawer = page.locator('#human-decisions-drawer-backdrop');
    const openResolvedTab = async () => {
      await page.locator('#human-decisions-btn').click();
      await drawer.getByRole('tab', { name: /已处理/ }).click();
    };

    // 1. Jump from 'watch' to known session 'chat' via 跳回原会话 (also closes mobile sidebar and highlights sourceTurnId)
    if (width === 360) {
      await page.locator('#menu-btn').click();
      await page.waitForFunction(() => document.querySelector('.sidebar')?.classList.contains('open'));
      await page.evaluate(() => window.HumanDecisionsUi.open());
      await drawer.getByRole('tab', { name: /已处理/ }).click();
    } else {
      await openResolvedTab();
    }
    await drawer.locator('[data-decision-id="dec_jump_known"]').getByRole('button', { name: '跳回原会话' }).click();
    await drawer.waitFor({ state: 'hidden', timeout: 2500 });
    await page.waitForFunction(() => window.uxFixture.state.activeSessionId === 'chat'
      && document.getElementById('chat-title')?.textContent === 'UX probe chat'
      && !document.querySelector('.sidebar')?.classList.contains('open'));
    await page.locator('.msg-row[data-turn-id="t_target_chat"].turn-jump-flash').waitFor({ timeout: 2500 });
    assert.equal(messageFetches.filter((id) => id === 'chat').length, 1, 'should navigate to source session exactly once');

    // 1b. Same-session jump with sourceTurnId retains .turn-jump-flash after post-loadMessages render
    await page.evaluate(() => {
      document.querySelectorAll('.turn-jump-flash').forEach((n) => n.classList.remove('turn-jump-flash'));
    });
    await openResolvedTab();
    await drawer.locator('[data-decision-id="dec_jump_known"]').getByRole('button', { name: '跳回原会话' }).click();
    await drawer.waitFor({ state: 'hidden', timeout: 2500 });
    await page.locator('.msg-row[data-turn-id="t_target_chat"].turn-jump-flash').waitFor({ timeout: 2500 });
    assert.equal(messageFetches.filter((id) => id === 'chat').length, 2, 'same-session jump refreshes and re-highlights target turn');

    // 2. Direct wah:select-session custom event also switches sessions without double-fetching
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('wah:select-session', { detail: { sessionId: 'watch' } }));
    });
    await page.locator('#messages').getByText('Hello from watch').waitFor({ timeout: 2500 });
    await page.waitForFunction(() => window.uxFixture.state.activeSessionId === 'watch'
      && document.getElementById('chat-title')?.textContent === 'Readonly chat');
    assert.equal(messageFetches.filter((id) => id === 'watch').length, 1, 'wah:select-session should switch once');

    // 3. Jump to a session not yet present in state.sessions ('s_remote_origin')
    await openResolvedTab();
    await drawer.locator('[data-decision-id="dec_jump_unloaded"]').getByRole('button', { name: '跳回原会话' }).click();
    await drawer.waitFor({ state: 'hidden', timeout: 2500 });
    await page.waitForFunction(() => window.uxFixture.state.activeSessionId === 's_remote_origin'
      && document.getElementById('chat-title')?.textContent === 'Remote Origin');

    // 4. Jump to a deleted/404 session recovers cleanly back to 's_remote_origin' with error notice
    assert.deepEqual(errors, [], 'happy-path jumps must produce zero browser errors');
    allowDeleted404 = true;
    await openResolvedTab();
    await drawer.locator('[data-decision-id="dec_jump_missing"]').getByRole('button', { name: '跳回原会话' }).click();
    await drawer.waitFor({ state: 'hidden', timeout: 2500 });
    await page.locator('#turn-rail-preview').getByText('无法跳回原会话').waitFor({ timeout: 2500 });
    await page.waitForFunction(() => window.uxFixture.state.activeSessionId === 's_remote_origin'
      && !window.uxFixture.state.loadingSession);
    allowDeleted404 = false;

    // 5. Jump when already on the target session (no sourceTurnId) shows confirmation instead of silent no-op
    await openResolvedTab();
    await drawer.locator('[data-decision-id="dec_jump_unloaded"]').getByRole('button', { name: '跳回原会话' }).click();
    await drawer.waitFor({ state: 'hidden', timeout: 2500 });
    await page.locator('#turn-rail-preview').getByText('已在原会话').waitFor({ timeout: 2500 });

    // 6. Dual network failure (target + fallback both fail) restores previous messages and clears loading spinner
    allowNetworkFailure = true;
    failNetworkAll = true;
    await openResolvedTab();
    await drawer.locator('[data-decision-id="dec_jump_known"]').getByRole('button', { name: '跳回原会话' }).click();
    await drawer.waitFor({ state: 'hidden', timeout: 2500 });
    await page.locator('#turn-rail-preview').getByText('无法跳回原会话').waitFor({ timeout: 2500 });
    await page.locator('#messages').getByText('Loaded remote origin').waitFor({ timeout: 2500 });
    assert.equal(await page.locator('.session-loading-state').count(), 0, 'loading spinner must not stay stuck after dual network failure');
    await page.waitForFunction(() => window.uxFixture.state.activeSessionId === 's_remote_origin'
      && !window.uxFixture.state.loadingSession);
    failNetworkAll = false;
    allowNetworkFailure = false;
    await page.evaluate(({ executionLink, remoteLink }) => {
      const { state, renderMessages } = window.uxFixture;
      state.messages.push(
        { messageId: 'm_dispatch', role: 'assistant', content: 'Chief dispatched work', dispatchedSessions: [executionLink, remoteLink] },
        { messageId: 'm_wo', role: 'system', content: 'Work notice', dispatchMeta: { workOrderId: 'wo_dispatch' }, dispatchedSessions: [executionLink] },
        { messageId: 'm_verify', role: 'system', content: 'Verification notice', superMasterVerificationMeta: { workOrderId: 'wo_dispatch' }, dispatchedSessions: [executionLink] },
      );
      renderMessages();
    }, { executionLink, remoteLink });
    const receipt = page.locator('[data-message-id="m_dispatch"] .dispatch-session-link');
    await receipt.first().waitFor({ state: 'visible' });
    assert.equal(await receipt.count(), 2);
    assert.match(await receipt.first().innerText(), /Target execution.*\n.*Probe DSH \(host-0\) · chat · wo_dispatch/);
    assert.equal(await receipt.nth(1).getAttribute('href'), remoteLink.href);
    for (const selector of ['.dispatch-notice-card', '.sm-verification-card']) {
      assert.equal(await page.locator(`${selector} .dispatch-session-link`).getAttribute('href'), executionLink.href);
    }
    assert.ok(await receipt.evaluateAll((links) => links.every((link) => link.clientHeight >= 36
      && link.scrollWidth <= link.clientWidth + 1) && document.documentElement.scrollWidth <= innerWidth + 1));
    const screenshotDir = process.env.DECISION_SCREENSHOT_DIR;
    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true });
      await receipt.first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(screenshotDir, `dispatch-receipts-${width}.png`) });
    }
    await openResolvedTab();
    const links = drawer.locator('[data-decision-id="dec_jump_known"] .dispatch-session-link');
    assert.equal(await links.count(), 2);
    assert.equal(await links.first().getAttribute('href'), executionLink.href);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `dispatch-decision-${width}.png`) });
    assert.equal(await links.first().evaluate((link) => {
      let intercepted;
      link.addEventListener('click', (event) => {
        intercepted = event.defaultPrevented;
        event.preventDefault();
      }, { once: true });
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
      return intercepted;
    }), false, 'modified clicks keep native link behavior');
    const beforeJump = messageFetches.filter((id) => id === 'chat').length;
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    await links.first().click();
    await drawer.waitFor({ state: 'hidden', timeout: 2500 });
    await page.locator('#messages').getByText('Hello from chat').waitFor({ timeout: 2500 });
    assert.equal(messageFetches.filter((id) => id === 'chat').length, beforeJump + 1);
    assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin, 'dispatch link must not reload the document');
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `dispatch-target-${width}.png`) });
    assert.deepEqual(errors, [], 'Decision Inbox jump flows must produce zero unexpected browser errors');
  });
}

for (const width of [360, 1280]) {
  test(`real browser: reorder top-level sidebar sections at ${width}px`, async (t) => {
    const site = await serveLocalSite({ bootstrap: true }); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const mobile = width === 360;
    const page = await browser.newPage({ viewport: { width, height: 800 }, locale: 'en', hasTouch: mobile, isMobile: mobile });
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(20_000);
    if (!mobile) await page.clock.install();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('response', (response) => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
    page.on('requestfailed', (request) => {
      if (request.failure()?.errorText !== 'net::ERR_ABORTED') errors.push(`${request.failure()?.errorText} ${request.url()}`);
    });
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      return route.fulfill({ json: ({
        '/api/auth/me': { authenticated: true, member: { memberId: 'owner', role: 'owner' } },
        '/api/projects': { projects: [] },
        '/api/hosts': { hosts: [] },
        '/api/sessions': { sessions: [], favorites: { memberId: 'owner', revision: 0, items: [] } },
        '/api/pubsub/negotiate': { mode: 'polling' },
      })[pathname] || {} });
    });
    const openSidebar = async () => {
      await page.locator('#app-view').waitFor();
      if (mobile) await page.locator('#menu-btn').click();
    };
    const sections = page.locator('#session-list > [data-sidebar-section]');
    const order = () => sections.evaluateAll((nodes) => nodes.map((node) => node.dataset.sidebarSection));
    const reorder = page.getByRole('button', { name: 'Reorder', exact: true });
    const done = page.getByRole('button', { name: 'Finish reordering' });
    const more = page.getByRole('button', { name: 'More actions for Devices' });
    const up = page.getByRole('menuitem', { name: 'Move up' });
    const down = page.getByRole('menuitem', { name: 'Move down' });
    const devices = sections.filter({ has: page.locator('[data-sidebar-disclosure="devices"]') });
    const grip = devices.locator('.sidebar-drag-handle');
    await page.goto(site.url);
    await openSidebar();
    await reorder.click();
    const original = await order();
    assert.ok(original.length >= 2);
    assert.equal(original.at(-1), 'devices');
    const expanded = await devices.locator('[data-sidebar-disclosure="devices"]').getAttribute('aria-expanded');
    for (let index = original.length - 1; index > 0; index -= 1) {
      if (mobile) {
        await more.tap();
        await up.tap();
      } else {
        await more.press('Enter');
        if (index === original.length - 1) {
          const beforeRefresh = await more.elementHandle();
          await page.clock.fastForward(15_001);
          await page.waitForFunction((node) => !node.isConnected, beforeRefresh);
          await beforeRefresh.dispose();
        }
        assert.equal(await up.evaluate((el) => el === document.activeElement), true);
        await page.keyboard.press('Enter');
        assert.equal(await more.evaluate((el) => el === document.activeElement), true);
      }
      assert.equal((await order())[index - 1], 'devices');
    }
    assert.equal(await devices.locator('[data-sidebar-disclosure="devices"]').getAttribute('aria-expanded'), expanded);
    assert.equal(await grip.isVisible(), true);
    assert.ok(await more.evaluate((el, floor) => el.getBoundingClientRect().height >= floor, mobile ? 30 : 22));
    await more.click();
    assert.equal(await up.isDisabled(), true);
    assert.ok(await page.locator('#session-list').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    if (mobile) await down.tap();
    else await page.keyboard.press('Enter');
    assert.equal((await order())[1], 'devices');
    const chiefHeader = page.locator('.sm-pinned-top');
    if (mobile) {
      await grip.scrollIntoViewIfNeeded();
      const source = await grip.boundingBox();
      const target = await chiefHeader.boundingBox();
      assert.ok(source && target);
      const x = source.x + source.width / 2;
      const fromY = source.y + source.height / 2;
      const toY = target.y + target.height / 2;
      const client = await page.context().newCDPSession(page);
      await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: fromY }] });
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: (fromY + toY) / 2 }] });
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: toY }] });
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await client.detach();
    } else {
      await grip.dragTo(chiefHeader);
    }
    assert.equal((await order())[0], 'devices');
    if (process.env.PROJECT_SCREENSHOT_DIR) {
      await mkdir(process.env.PROJECT_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.PROJECT_SCREENSHOT_DIR, `${width}-sidebar-reorder.png`) });
    }
    await done.click();
    assert.equal(await more.isVisible(), false);
    await page.reload();
    await openSidebar();
    await reorder.waitFor();
    assert.deepEqual(await order(), ['devices', ...original.slice(0, -1)]);
    assert.deepEqual(errors, []);
  });
}

for (const width of [360, 1280]) {
  test(`real browser: owner can mute Fleet Health findings and safely update at ${width}px`, async (t) => {
    const site = await serveLocalSite({ bootstrap: true }); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 800 }, locale: 'zh-CN',
      hasTouch: width === 360, isMobile: width === 360 });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const patchKey = `git:push_warning:owner/${'r'.repeat(60)}`;
    const writes = [];
    let muted = false;
    let updating = false;
    let member = { memberId: 'owner', role: 'owner' };
    await page.route('**/api/**', (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      const json = (body) => route.fulfill({ json: body });
      if (pathname === '/api/auth/me') return json({ authenticated: true, member });
      if (pathname === '/api/projects') return json({ projects: [] });
      if (pathname === '/api/fleet/health') {
        assert.equal(member.role, 'owner');
        return json({
          state: 'healthy', metrics: { enabledHosts: 1, healthyOnlineHosts: 1, activeDefects: muted ? 2 : 3, mutedDefects: Number(muted) },
          hosts: [{
            hostId: 'worker', displayName: 'Test agent', online: true, enabled: true, registered: true,
            updateAvailable: true, safeUpdateEligible: true,
            cooldowns: updating ? [{ key: 'version:update_available', expiresAt: '2026-12-19T00:00:00Z' }] : [],
            inactiveMutedDefects: [], defects: [
              { key: 'version:update_available', remediationClass: 'l1_l2_deterministic' },
              { key: patchKey, remediationClass: 'l2_cho_diagnose', muted },
              { key: 'auth:copilot_signed_out', remediationClass: 'l3_human_required' },
            ],
          }],
        });
      }
      if (pathname === '/api/fleet/hosts/worker/muted-defects') {
        assert.equal(request.method(), 'PATCH');
        const patch = request.postDataJSON();
        writes.push(patch);
        muted = patch.muted;
        return json({ mutedDefects: muted ? [patchKey] : [] });
      }
      if (pathname === '/api/fleet/hosts/worker/remediate') {
        assert.equal(request.method(), 'POST');
        writes.push(request.postDataJSON());
        updating = true;
        return json({ dispatched: true });
      }
      if (pathname === '/api/pubsub/negotiate') return json({ mode: 'polling' });
      return json({});
    });
    async function openSettings() {
      await page.goto(site.url);
      await page.locator('#app-view').waitFor();
      if (width === 360) await page.locator('#menu-btn').click();
      await page.locator('#devices-btn').click();
      await page.locator('#admin-modal').waitFor();
    }

    await openSettings();
    const panel = page.locator('#fleet-health-panel');
    await page.locator('#tab-btn-agents').click();
    await panel.getByText(/1\/1 个健康在线/).click();
    const defect = panel.locator('.azure-profile').filter({ hasText: patchKey });
    await defect.getByRole('button', { name: '静默', exact: true }).click();
    await defect.getByText('已静默', { exact: true }).waitFor();
    await defect.getByRole('button', { name: '取消静默' }).click();
    await defect.getByRole('button', { name: '静默', exact: true }).waitFor();
    const update = panel.getByRole('button', { name: '立即安全更新' });
    assert.ok((await update.boundingBox()).height >= 36);
    await update.click();
    await panel.getByText(/冷却至/).waitFor();
    assert.equal(await update.isDisabled(), true);
    for (const badge of ['自动自愈 L1/L2', '需 CHO 排查 L2', '需人工处理 L3']) {
      assert.equal(await panel.getByText(badge, { exact: true }).isVisible(), true);
    }
    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    assert.deepEqual(writes, [{ key: patchKey, muted: true }, { key: patchKey, muted: false }, { action: 'update' }]);

    member = { memberId: 'reader', role: 'family' };
    await openSettings();
    assert.equal(await page.locator('#tab-btn-agents').isVisible(), false);
    assert.equal(await panel.isVisible(), false);
    assert.deepEqual(errors, []);
  });
}

for (const [width, locale] of [[360, 'zh-CN'], [1280, 'en']]) {
  test(`real browser: owner previews, saves and resets Hub branding at ${width}px`, { timeout: 60_000 }, async t => {
    const site = await serveLocalSite({ bootstrap: true }); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 800 }, locale, reducedMotion: 'reduce',
      hasTouch: width === 360, isMobile: width === 360 });
    page.setDefaultTimeout(8000);
    const isEnglish = locale === 'en';
    const defaults = {
      brand: { en: 'Manifest', zh: '妄想成真', subtitle: '画饼输入，现实输出' },
      roles: { chief: { en: 'Chief', zh: '赛博智囊' }, lead: { en: 'Lead', zh: '赛博灯神' },
        builder: { en: 'Builder', zh: '赛博牛马' }, reviewer: { en: 'Reviewer', zh: '审校员' } },
    };
    const brandPatch = { en: 'Orbit & Co', zh: '轨道', subtitle: '' };
    const roles = { chief: { en: 'Pilot', zh: '领航员' }, lead: { en: 'Captain', zh: '队长' },
      builder: { en: 'Maker', zh: '创作者' }, reviewer: { en: 'Auditor', zh: '核查员' } };
    let settings;
    let account = 'owner';
    const writes = [];
    const updatedAt = new Date().toISOString();
    const sessions = [
      { sessionId: 'room', title: 'Preserved project name', kind: 'room', participants: ['host'], leadHostId: 'host', updatedAt },
      { sessionId: 'chief', title: 'Super Master', isSuperMaster: true, sessionRole: 'super_master', hostId: 'host', updatedAt },
      { sessionId: 'build', title: 'Build task', hostId: 'host', workOrderId: 'order', workOrderRoomId: 'room', updatedAt },
      { sessionId: 'review', title: 'Review task', hostId: 'host', isSuperMaster: true, sessionRole: 'super_master_verifier', updatedAt },
    ];
    await page.route('**/api/**', route => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      const json = (body, status = 200) => route.fulfill({ json: body, status });
      if (pathname === '/api/auth/me') return account
        ? json({ authenticated: true, member: { memberId: account, role: account }, branding: settings })
        : json({ authenticated: false, branding: { brand: settings?.brand ?? defaults.brand } });
      if (pathname === '/api/settings/branding') {
        assert.equal(request.method(), 'PATCH');
        const patch = request.postDataJSON();
        writes.push(patch);
        if (patch.brand?.en?.includes('<')) return json({ error: 'Use plain text.' }, 400);
        settings = patch.reset ? defaults : { brand: brandPatch, roles };
        return json({ branding: settings });
      }
      if (pathname === '/api/projects') return json({ projects: [] });
      if (pathname === '/api/hosts') return json({ hosts: [{ hostId: 'host', displayName: 'Test agent', adapterType: 'dsh', online: true }] });
      if (pathname === '/api/sessions') return json({ sessions });
      if (pathname === '/api/pubsub/negotiate') return json({ mode: 'polling' });
      const [, id] = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/) || [];
      if (id) return json({ session: sessions.find(item => item.sessionId === id), messages: [] });
      return json({});
    });
    const goto = async (session = 'room') => {
      await page.goto(`${site.url}/?session=${session}`);
      await page.locator('#app-view').waitFor();
    };
    const openSettings = async () => {
      if (!isEnglish) await page.locator('#menu-btn').click();
      await page.locator('#devices-btn').click();
      await page.locator('#admin-modal').waitFor();
    };
    const language = isEnglish ? 'en' : 'zh';
    const editor = page.locator('#branding-settings');
    const input = name => editor.locator(`input[name="${name}"]`);
    const save = editor.locator('button[type=submit]');
    const status = editor.getByRole('status');
    const sidebarBrand = page.locator('#brand-title');
    const previewRoles = editor.locator('.branding-preview li');
    const defaultRolePreview = Object.values(defaults.roles).map(({ en, zh }) => `${en} · ${zh}`);

    await goto();
    await openSettings();
    assert.equal(await sidebarBrand.textContent(), defaults.brand[language]);
    assert.equal(await page.locator('.sm-entry-label').textContent(), defaults.roles.chief[language]);
    assert.deepEqual(await previewRoles.allTextContents(), defaultRolePreview);
    for (const [role, { zh }] of Object.entries(defaults.roles)) {
      assert.equal(await input(`roles.${role}.zh`).getAttribute('placeholder'), zh);
    }
    await input('brand.en').fill('<b>Not markup</b>');
    assert.match(await editor.locator('.branding-preview strong').textContent(), /<b>Not markup<\/b>/);
    assert.equal(await editor.locator('.branding-preview b').count(), 0);
    await save.click();
    await status.getByText(/Use plain text/).waitFor();
    assert.deepEqual(writes[0], { brand: { en: '<b>Not markup</b>' } });
    assert.equal(await sidebarBrand.textContent(), defaults.brand[language], 'a failed save does not change the active brand');

    for (const [key, value] of Object.entries(brandPatch)) await input(`brand.${key}`).fill(value);
    for (const [role, labels] of Object.entries(roles)) {
      for (const [key, value] of Object.entries(labels)) await input(`roles.${role}.${key}`).fill(value);
    }
    assert.equal(await editor.locator('.branding-preview p').isVisible(), false);
    assert.deepEqual(await previewRoles.allTextContents(),
      Object.values(roles).map(({ en, zh }) => `${en} · ${zh}`));
    assert.equal(await sidebarBrand.textContent(), defaults.brand[language], 'draft stays in the preview until saved');
    await save.click();
    await status.getByText(isEnglish ? 'Saved.' : '已保存。', { exact: true }).waitFor();
    assert.deepEqual(writes[1], { brand: brandPatch, roles });
    assert.equal(await sidebarBrand.textContent(), brandPatch[language]);
    assert.ok((await page.title()).startsWith(brandPatch[language]));
    assert.equal(await page.locator('.sm-entry-label').textContent(), roles.chief[language]);
    assert.equal(await page.locator('#host-status-text [data-hub-role="lead"]').textContent(), roles.lead[language]);
    assert.equal(await page.locator('#chat-title').textContent(), 'Preserved project name');
    assert.equal(await page.locator('#login-brand-title').textContent(), brandPatch[language]);
    assert.equal(await page.locator('#login-brand-subtitle').evaluate(el => el.hidden), true);
    assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'editor must fit the settings dialog');
    assert.ok((await save.boundingBox()).height >= 36);

    if (isEnglish) {
      for (const [id, expected] of [['build', roles.builder.en], ['review', roles.reviewer.en]]) {
        await goto(id);
        const badge = page.locator('#chat-role-badge');
        await badge.waitFor();
        assert.equal(await badge.textContent(), expected);
      }
      account = 'family';
      await goto();
      await openSettings();
      assert.equal(await editor.isVisible(), false);
      account = null;
      await page.goto(site.url);
      await page.locator('#login-view').waitFor();
      assert.equal(await page.locator('#login-brand-title').textContent(), brandPatch.en);
      assert.equal(await page.locator('#login-brand-subtitle').isVisible(), false);
      account = 'owner';
      await goto();
      await openSettings();
    }
    await editor.locator('[data-branding-reset]').click();
    await status.getByText(isEnglish ? 'Defaults restored.' : '已恢复默认。', { exact: true }).waitFor();
    assert.deepEqual(writes.at(-1), { reset: true });
    assert.equal(await sidebarBrand.textContent(), defaults.brand[language]);
    assert.equal(await page.locator('.sm-entry-label').textContent(), defaults.roles.chief[language]);
    assert.equal(await input('brand.subtitle').inputValue(), defaults.brand.subtitle);
    assert.deepEqual(await previewRoles.allTextContents(), defaultRolePreview);
  });
}

const copy = {
  'zh-CN': { heads: ['项目', '收藏', '群聊', '游戏房', '算力', '外设'], games: ['谁是卧底', '狼人杀', '角色扮演沙盒', '山顶木屋拍卖'],
    times: ['刚刚', '7分钟', '3小时', '1天'], count: '5局' },
  en: { heads: ['Projects', 'Favorites', 'Group Chat', 'Game Room', 'Compute', 'Devices'], games: ["Who's the Spy", 'Werewolf', 'RPG Sandbox', 'Cabin Auction'],
    times: ['just now', '7m', '3h', '1d'], count: '5 live' },
};
const header = '.sidebar-section-header .sidebar-section-title-wrap';
const current = '.session-list [aria-current="true"]';
const projectTitle = 'Flight Review'.repeat(12);
const projectRepo = `dev.azure.com/o365exchange/o365%20core/flightreview-${'long-branch-name-'.repeat(8)}`;

async function seed(page, touch) {
  await page.evaluate(renderLocalState, 'idle');
  await page.evaluate(() => {
    const { state, renderSessions } = window.uxFixture;
    state.member.role = 'owner';
    const now = Date.now();
    const items = [0, 7, 180, 1440].map((minutes, i) => ({
      sessionId: i ? `history-${i}` : 'chat', hostId: 'host-0', workspaceId: 'repo',
      title: ['Chat', 'Build', 'Review', 'Archive'][i], updatedAt: new Date(now - minutes * 60_000).toISOString(),
    }));
    state.sessions = [...items, { sessionId: 'room', kind: 'room', title: 'Team', participants: [] }];
    // Include a finished game: the capsule counts live games, not total games.
    state.gameRoom.games = Array.from({ length: 6 }, (_, i) => ({ gameType: 'undercover', gameId: `g${i}`,
      title: `Board ${i}`, phase: i === 5 ? 'finished' : 'active', round: 1 }));
    renderSessions();
  });
  if (touch) {
    await page.locator('#menu-btn').tap();
    await page.waitForFunction(() => Math.abs(document.querySelector('.sidebar.open')?.getBoundingClientRect().x) < 1);
  }
}

async function checkCopy(page, language) {
  const expected = copy[language];
  const prevExpanded = await page.evaluate(() => document.querySelector('.sidebar-section-title-wrap[aria-expanded="true"]')?.dataset.sidebarDisclosure || '');
  const openSection = async (key) => {
    const btn = page.locator(`[data-sidebar-disclosure="${key}"]`);
    if (await btn.getAttribute('aria-expanded') !== 'true') await btn.click();
  };
  assert.equal(await page.locator('html').getAttribute('lang'), language);
  assert.deepEqual(await page.locator(`${header} .sidebar-section-title`).allTextContents(), expected.heads);
  await openSection('machines');
  for (const [i, title] of ['Chat', 'Build', 'Review', 'Archive'].entries()) {
    const row = page.locator('.machines-section .tree-session-row').filter({
      has: page.getByText(title, { exact: true }),
    });
    assert.equal(await row.locator('.tree-session-time').textContent(), expected.times[i]);
  }
  await openSection('games');
  assert.deepEqual(await page.locator('.game-entity-name').allTextContents(), expected.games);
  assert.equal(await page.locator('.game-entity-count').first().textContent(), expected.count);
  for (const selector of ['.game-entity-row .room-create-btn', '.project-section .room-create-btn', '#sidebar-reorder-btn', '#sidebar-close-btn']) {
    const label = await page.locator(selector).first().getAttribute('aria-label');
    assert.ok(label && /\p{Script=Han}/u.test(label) === (language === 'zh-CN'), `${language}: ${selector} aria-label: ${label}`);
  }
  for (const selector of [header, '.game-entity-main']) {
    const titles = await page.locator(selector).evaluateAll(nodes => nodes.map(n => n.title));
    assert.ok(titles.length && titles.every(text => text && /\p{Script=Han}/u.test(text) === (language === 'zh-CN')),
      `${language}: ${selector} titles: ${titles}`);
  }
  await checkSidebarLanguage(page, language);
  if (prevExpanded) await openSection(prevExpanded);
  else {
    const cur = page.locator('.sidebar-section-title-wrap[aria-expanded="true"]');
    if (await cur.count()) await cur.first().click();
  }
}

async function checkSidebarLanguage(page, language) {
  const leaks = await page.locator('#sidebar').evaluate((sidebar, language) => {
    // Fixture-provided names are intentionally English; brand/product names may remain unchanged in Chinese.
    const wrong = language === 'en' ? /\p{Script=Han}/u :
      /\b(?:Projects|Machines|Compute|Devices|Group Chat|Game Room|Who's the Spy|Werewolf|RPG Sandbox|just now|\d+[mhd]|\d+ live|expand|collapse|unread|offline|online|running|idle|lobby|settings|sign out|new game|new project|spectate|rounds?|reorder|rename|delete)\b/i;
    const found = [];
    for (const el of [sidebar, ...sidebar.querySelectorAll('*')]) {
      if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
      const entries = [['title', el.getAttribute('title')], ['aria-label', el.getAttribute('aria-label')],
        ...[...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => ['text', n.textContent.trim()])];
      for (const [kind, value] of entries) {
        if (el.id === 'sidebar-language-btn' && kind === 'text' && value === '中文') continue;
        if (value && wrong.test(value)) found.push(`${el.id || el.getAttribute('class') || el.tagName}.${kind}: ${value}`);
      }
    }
    return [...new Set(found)];
  }, language);
  assert.deepEqual(leaks, [], `${language}: unexpected language in the rendered sidebar, including accessible names and tooltips`);
}

test('real browser: automatic coordinator phases follow PubSub and polling through registered session routes', async (t) => {
  const require = createRequire(import.meta.url);
  const routes = [];
  const load = Module._load;
  const registration = t.mock.method(Module, '_load', function (name, ...args) {
    return name === '@azure/functions' ? { app: { http: (_, route) => routes.push(route) } } : load.call(this, name, ...args);
  });
  require('../../api/src/functions/sessions.js');
  require('../../api/src/functions/sessionQueue.js');
  registration.mock.restore();
  const { signSessionToken } = require('../../api/src/lib/auth.js');
  const { MemoryStore, resetStoreForTest } = require('../../api/src/lib/store.js');
  const member = { memberId: 'probe', role: 'owner', githubLogin: 'fixture-owner' };
  for (const [key, value] of Object.entries({
    HUB_MEMBERS_JSON: JSON.stringify([member]), HUB_OWNER_GITHUB_LOGIN: member.githubLogin,
    HUB_SESSION_SECRET: 'automatic-phase-browser-fixture', WEB_PUBSUB_CONNECTION_STRING: undefined,
  })) {
    const old = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  const headers = { cookie: `hub_session=${signSessionToken(member.memberId)}` };
  const site = await serveLocalSite();
  t.after(() => site.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const host = { hostId: 'host-0', online: true, adapterType: 'copilot-cli' };
  await store.upsertHost(host);

  for (const trigger of ['PubSub', 'polling']) await t.test(trigger, async (t) => {
    const page = await browser.newPage({ viewport: { width: trigger === 'PubSub' ? 360 : 1280, height: 800 } });
    t.after(() => page.close());
    const calls = [];
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      const parts = pathname.slice('/api/'.length).split('/');
      if (parts[0] !== 'sessions') return route.fulfill({ json: {} });
      for (const { route: pattern, methods, handler } of routes) {
        const segments = pattern?.split('/');
        if (!methods.includes(request.method()) || segments?.length !== parts.length) continue;
        const params = {};
        if (!segments.every((segment, i) => {
          if (!segment.startsWith('{')) return segment === parts[i];
          params[segment.slice(1, -1)] = decodeURIComponent(parts[i]);
          return true;
        })) continue;
        const result = await handler({ method: request.method(), url: request.url(), headers, params });
        calls.push({ pathname, status: result.status });
        return route.fulfill({ status: result.status, json: result.jsonBody });
      }
      calls.push({ pathname, status: 404 });
      return route.fulfill({ status: 404, json: { error: 'Route not registered' } });
    });

    const fields = { hostId: host.hostId, memberId: member.memberId, ...(trigger === 'PubSub' ? { isSuperMaster: true }
      : { sessionRole: 'project_coordinator', projectId: 'proj_phase', projectRepo: 'acme/platform' }) };
    const previous = await store.createSession({ ...fields, title: 'Previous phase' });
    const project = fields.projectId && { projectId: fields.projectId, ownerMemberId: member.memberId,
      primaryRepo: fields.projectRepo, name: 'Platform', slug: 'platform' };
    if (project) await store.saveProject(member.memberId, { ...project, coordinatorSessionId: previous.sessionId });
    await store.appendMessage(previous.sessionId, { role: 'assistant', content: 'Previous phase transcript' });
    await page.goto(site.url);
    await page.evaluate(async ({ member, host, previousId }) => {
      const app = window.uxFixture;
      app.state.member = member;
      app.state.hosts = [host];
      app.showApp();
      await app.loadSessions(previousId);
    }, { member, host, previousId: previous.sessionId });
    assert.equal(await page.getByText('Previous phase transcript', { exact: true }).count(), 1);
    await page.locator('#prompt-input').fill('Draft survives the switch');
    const next = await store.createSession({ ...fields, title: 'Successor phase' });
    await store.updateSession(next.sessionId, { previousSessionId: previous.sessionId });
    await store.updateSession(previous.sessionId, { archivedAt: new Date().toISOString(), nextSessionId: next.sessionId,
      automaticRolloverReason: 'native_checkpoint_recovery' });
    if (project) await store.saveProject(member.memberId, { ...project, coordinatorSessionId: next.sessionId });
    await store.appendMessage(next.sessionId, { role: 'assistant', content: 'Successor phase transcript' });
    calls.length = 0;
    const change = { automatic: true, previousSessionId: previous.sessionId, sessionId: next.sessionId };
    try {
      await page.evaluate(({ trigger, change }) => trigger === 'PubSub'
        ? window.uxFixture.handleHubEvent({ type: 'session.phase.changed', sessionId: change.previousSessionId, payload: change })
        : window.uxFixture.loadMessages(change.previousSessionId, { isPoll: true }), { trigger, change });
      await page.getByText('Successor phase transcript', { exact: true }).waitFor({ timeout: 5000 });
    } finally {
      assert.deepEqual(calls.filter(({ status }) => status >= 400), [], `${trigger}: session requests must use registered routes`);
    }
    assert.ok(calls.some(({ pathname }) => pathname === '/api/sessions'));
    assert.equal(new URL(page.url()).searchParams.get('session'), next.sessionId);
    assert.equal(await page.locator('#prompt-input').inputValue(), 'Draft survives the switch');
  });
});

for (const [width, touch] of [[1280, false], [390, true], [360, true]]) {
  test(`real browser: Project Lead workspace and scoped tools at ${width}px`, { timeout: 60000 }, async (t) => {
    const require = createRequire(import.meta.url);
    const load = Module._load;
    const registration = t.mock.method(Module, '_load', function (name, ...args) {
      return name === '@azure/functions' ? { app: { http() {} } } : load.call(this, name, ...args);
    });
    const { handleProjectCoordinator, handleProjectPhases } = require('../../api/src/functions/projects.js');
    const { handleListMessages } = require('../../api/src/functions/sessions.js');
    // Load the lazy queue route while Azure registration is stubbed for browser-only CI.
    require('../../api/src/functions/sessionQueue.js');
    const { signSessionToken } = require('../../api/src/lib/auth.js');
    const { MemoryStore, resetStoreForTest } = require('../../api/src/lib/store.js');
    registration.mock.restore();
    const store = new MemoryStore();
    resetStoreForTest(store);
    t.after(() => resetStoreForTest(null));
    for (const [name, value] of Object.entries({
      HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'probe', role: 'owner', githubLogin: 'fixture-owner' }]),
      HUB_OWNER_GITHUB_LOGIN: 'fixture-owner',
      HUB_SESSION_SECRET: 'project-lead-browser-fixture-secret',
      WEB_PUBSUB_CONNECTION_STRING: undefined,
    })) {
      const previous = process.env[name];
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
      t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    }
    const headers = { cookie: `hub_session=${signSessionToken('probe')}` };
    const transcript = 'Previous Project Lead phase transcript';
    const site = await serveLocalSite({ bootstrap: true }); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: touch, isMobile: touch,
      locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    const errors = [];
    const hostError = (url) => new URL(url, site.url).pathname === '/api/projects/proj_platform/hosts';
    const expectedErrors = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && !(hostError(message.location().url) && message.text().includes('503'))) {
        errors.push(message.text());
      }
    });
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('requestfailed', (request) => errors.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText}`));
    page.on('response', (response) => {
      if (response.status() === 503 && hostError(response.url())) expectedErrors.push(503);
      else if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
    });
    let project = { name: 'Platform', slug: 'platform', primaryRepo: 'acme/platform', additionalRepos: ['acme/docs'],
      projectId: 'proj_platform', ownerMemberId: 'probe', defaultHostId: 'retired-host' };
    let session, created, backedPhase = false, failHostRefresh = false, deferPlacementOnce = false, role = 'member';
    const archives = new Map();
    const hostRequests = [];
    let bindings = 0, scopedReads = 0, decisions = 0, chatLedgerReads = 0;
    const phaseRequests = [];
    let releaseTurn;
    const turnResponse = new Promise((resolve) => { releaseTurn = resolve; });
    t.after(releaseTurn);
    const chief = { sessionId: 'chief', title: 'Chief', isSuperMaster: true, memberId: 'probe', hostId: 'host-0' };
    const otherLead = { sessionId: 'other-lead', title: 'Other Lead', sessionRole: 'project_coordinator',
      projectId: 'proj_other', memberId: 'probe' };
    const items = [];
    const git = { repo: 'acme/platform', remoteHost: 'github.com', pushHealth: 'ok', canCreatePr: true };
    const matchingHost = { hostId: 'host-0', displayName: 'Matching fixture host', online: true, managed: true,
      loadSummary: { memoryPct: 47 },
      workspaceTree: [{ workspaceId: 'repo', path: '/repo', git }] };
    const hosts = [
      { hostId: 'host-1', displayName: 'A different Git server', online: true, managed: true,
        workspaceTree: [{ workspaceId: 'other', path: '/other', git: { ...git, remoteHost: 'git.example.com' } }] },
      matchingHost,
      { hostId: 'host-2', displayName: 'Offline registered host', online: false, managed: true,
        workspaceTree: [{ workspaceId: 'ado', path: '/ado',
          git: { repo: 'dev.azure.com/acme/my%20project/hub', remoteHost: 'ssh.dev.azure.com', pushHealth: 'warning' } }] },
      { hostId: 'stale-guest', online: false, managed: false },
    ];
    const order = { title: '<img src=x> approval', workOrderId: 'o', roomId: 'chief',
      bucket: 'needs_decision', status: 'blocked', decisionAbandonEligible: true };
    const capture = async (state) => {
      if (!process.env.PROJECT_SCREENSHOT_DIR) return;
      await mkdir(process.env.PROJECT_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.PROJECT_SCREENSHOT_DIR, `${width}-${state}.png`) });
    };
    await page.route('**/api/**', async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      const method = route.request().method();
      const json = (body, status = 200) => route.fulfill({ json: body, status });
      if (pathname === '/api/auth/me') return json({ authenticated: true, member: { memberId: 'probe', role } });
      if (pathname === '/api/pubsub/negotiate') return json({ mode: 'polling' });
      if (pathname === '/api/hosts') return json({ hosts });
      if (pathname === '/api/super-master/policy') return json({ policy: { delegationMode: 'prefer_delegate', verificationMode: 'light',
        actionRules: { destructive_git: 'deny' }, customGuards: ['Fixture custom guard'] },
      actions: [{ key: 'destructive_git', label: '破坏性 Git 操作', description: ' fixture description' }] });
      if (pathname === '/api/projects') {
        if (method === 'POST') {
          created = { ...route.request().postDataJSON(), projectId: 'proj_created' };
          return json({ project: created }, 201);
        }
        return json({ projects: [project, ...(created ? [created] : [])] });
      }
      if (pathname === '/api/projects/proj_platform') {
        assert.equal(method, 'PATCH', 'click does not load an overview');
        project = { ...project, ...route.request().postDataJSON() };
        if (deferPlacementOnce) {
          deferPlacementOnce = false;
          return json({ project, placementWarning: { code: 'PROJECT_NO_HOST' } });
        }
        return json({ project });
      }
      if (pathname === '/api/projects/proj_platform/coordinator') {
        assert.equal(method, 'POST');
        const body = route.request().postDataJSON();
        if (body.action === 'switchHost') {
          hostRequests.push(body);
          session = { ...session, hostId: body.hostId || 'host-0', workspaceId: 'repo', workspacePath: '/repo',
            runnerEpoch: (session.runnerEpoch || 1) + 1 };
          return json({ project, sessionId: session.sessionId, session, queue: {
            sessionId: session.sessionId, queueVersion: hostRequests.length,
            queuedTurns: body.hostId ? [{ id: 'q_switch', prompt: 'Queued after host switch' }] : [],
          } });
        }
        if (body.action) {
          phaseRequests.push(body);
          if (!backedPhase) {
            for (const host of hosts.filter((record) => record.online)) await store.upsertHost({ ...host, adapterType: 'dsh' });
            await store.createSession({ ...session, projectRepo: project.primaryRepo });
            await store.saveProject('probe', { ...project, ownerMemberId: 'probe' });
            await store.appendMessage(session.sessionId, { role: 'user', content: transcript });
            backedPhase = true;
          }
          const result = await handleProjectCoordinator({ method, headers, params: { projectId: project.projectId }, json: async () => body });
          if (result.jsonBody.session) session = result.jsonBody.session;
          if (result.jsonBody.project) project = result.jsonBody.project;
          if (result.jsonBody.previousSession) archives.set(result.jsonBody.previousSession.sessionId, result.jsonBody.previousSession);
          return json(result.jsonBody, result.status);
        }
        bindings++;
        session = { memberId: 'probe', sessionId: 's_coord', sessionRole: 'project_coordinator', kind: 'direct',
          projectId: project.projectId, title: project.name, hostId: 'host-1', workspaceId: 'other', updatedAt: new Date().toISOString() };
        project = { ...project, coordinatorSessionId: session.sessionId };
        return json({ project, sessionId: session.sessionId });
      }
      if (pathname === '/api/super-master/work-orders') {
        const scoped = searchParams.get('projectId') === project.projectId;
        if (scoped) scopedReads++;
        const workOrders = scoped ? [order] : [order, { ...order, workOrderId: 'unrelated', title: 'Unrelated approval' }];
        return json({ workOrders, offset: 0, total: workOrders.length, hasMore: false });
      }
      if (pathname === '/api/super-master/work-orders/o/decision') {
        const { roomId, action } = route.request().postDataJSON();
        assert.deepEqual({ roomId, action }, { roomId: 'chief', action: 'resolve' });
        decisions++;
        Object.assign(order, { bucket: 'completed_digest', humanResolvedAt: new Date().toISOString() });
        return json({ workOrder: order });
      }
      if (pathname === '/api/projects/proj_platform/hosts') {
        if (failHostRefresh) return json({ error: 'Fixture host refresh failed' }, 503);
        const matchingHosts = hosts.filter(({ hostId }) => ['host-0', 'host-next'].includes(hostId)).map((host) => ({
          hostId: host.hostId, displayName: host.displayName, online: true, primaryMatch: true,
          executionHealthy: true, pushHealth: 'ok', canCreatePr: true, memoryPct: 47,
        }));
        return json({ matchingHosts, currentHost: session && {
          hostId: session.hostId, displayName: hosts.find(({ hostId }) => hostId === session.hostId)?.displayName,
          eligible: matchingHosts.some(({ hostId }) => hostId === session.hostId),
        } });
      }
      if (pathname === '/api/projects/proj_platform/phases') {
        if (!backedPhase) return json({ phases: [] });
        const result = await handleProjectPhases({ method, headers, params: { projectId: project.projectId } });
        return json(result.jsonBody, result.status);
      }
      if (pathname.startsWith('/api/memory') && searchParams.get('projectId') === project.projectId) {
        if (method === 'GET') return json({ items: items.filter((item) => item.active !== false), maxItems: 20, activeCount: items.filter((item) => item.active !== false).length,
          inherited: [{ id: 'global', title: 'Global preference', content: 'Keep replies short.', scope: 'global' }] });
        if (method === 'POST') {
          const item = { ...route.request().postDataJSON(), id: 'repo-note' };
          assert.equal(item.scope, 'repo:acme/docs');
          items.push(item);
        } else Object.assign(items[0], method === 'DELETE' ? { active: false } : route.request().postDataJSON());
        return json({ item: items[0] });
      }
      if (pathname === '/api/sessions') return json({
        sessions: [session, ...archives.values(), chief, otherLead].filter(Boolean),
      });
      const [, sessionId, endpoint] = pathname.match(/^\/api\/sessions\/([^/]+)\/(messages|work-orders)$/) || [];
      if (pathname === `/api/sessions/${session?.sessionId}/turns` && method === 'POST') {
        const body = route.request().postDataJSON();
        await turnResponse;
        const turnId = 'turn-once';
        const message = { turnId, messageId: 'message-once', role: 'user', content: body.prompt, localEditOverride: 'turn_once' };
        await store.appendMessage(session.sessionId, message);
        return json({ turnId, message }, 202);
      }
      if (pathname === `/api/sessions/${session?.sessionId}/queue` && method === 'POST') {
        const body = route.request().postDataJSON();
        return json({ sessionId: session.sessionId, queueVersion: 1,
          queuedTurns: [{ ...body, id: 'queued-without-grant', sessionId: session.sessionId }] }, 201);
      }
      if (endpoint === 'messages') {
        if (backedPhase && (sessionId === session.sessionId || archives.has(sessionId))) {
          const result = await handleListMessages({ headers, params: { sessionId }, url: route.request().url() });
          return json(result.jsonBody, result.status);
        }
        return json({ session: [session, chief, otherLead].find((record) => record?.sessionId === sessionId), messages: [] });
      }
      if (endpoint === 'work-orders') {
        if (sessionId === session?.sessionId) chatLedgerReads++;
        return json({ workOrders: [] });
      }
      if (pathname.endsWith('/queue')) return json({ queue: { items: [] } });
      return json({});
    });
    await page.goto(site.url);
    await page.locator('#app-view').waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.locator('.project-section').count(), 0, 'not shown to non-owners');
    role = 'owner';
    await page.reload();
    await page.locator('#app-view').waitFor();
    await page.waitForLoadState('networkidle');
    if (touch) await page.locator('#menu-btn').tap();
    const section = page.locator('.project-section');
    const header = section.locator(':scope > .sidebar-section-header');
    const disclosure = header.locator('.sidebar-section-title-wrap');
    await disclosure.waitFor();
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
    assert.equal(await disclosure.locator('svg.sidebar-section-icon').count(), 1);
    await disclosure.press('Enter');
    const platform = section.getByRole('button', { name: /Platform.*acme\/platform/ });
    await platform.waitFor();
    const dialog = page.locator('.project-dialog[open], #sm-policy-modal[open]');
    const inBounds = () => dialog.evaluate((el) => {
      const editor = el.querySelector('.project-editor-content');
      const scroller = el.querySelector('.sm-modal-body');
      return el.scrollWidth <= el.clientWidth + 1 && (!editor || editor.scrollWidth <= editor.clientWidth + 1)
        && (!scroller || scroller.scrollWidth <= scroller.clientWidth + 1)
        && el.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth + 1;
    });
    const preferred = dialog.getByRole('combobox', { name: /首选宿主机|Preferred host/ });
    const matches = preferred.locator('optgroup').first();
    const english = !touch;
    if (english) await page.locator('#sidebar-language-btn').click();
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, width === 360 ? 'tech' : 'business');
    const repo = dialog.getByRole('textbox', { name: /主仓库|Primary repository/ });
    const name = dialog.getByRole('textbox', { name: /^(名称|Name)$/ });
    const slug = dialog.locator('[name=slug]');
    const expectDetails = async (expectedName, expectedSlug) => {
      assert.equal(await name.inputValue(), expectedName);
      assert.equal(await slug.inputValue(), expectedSlug);
    };
    await section.getByRole('button', { name: /· Platform$/ }).click();
    await dialog.getByRole('heading', { name: english ? 'Lead settings · Platform' : '赛博灯神配置 · Platform' }).waitFor();
    await dialog.getByRole('heading', { name: english ? 'Inherited from Chief' : '继承自 赛博智囊' }).waitFor();
    await dialog.getByText('Fixture custom guard', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: english ? 'Reset and hand over' : '重置并交接新会话' }).waitFor();
    await repo.fill('https://github.com/Acme/Another-Repo');
    await expectDetails('Platform', 'platform');
    await name.fill('Changed name');
    await expectDetails('Changed name', 'platform');
    await dialog.getByRole('button', { name: /^(关闭|Close)$/ }).click();

    const create = header.getByRole('button', { name: english ? 'New project' : '新建项目', exact: true });
    assert.equal(await create.locator('svg').count(), 1);
    assert.equal(await create.getAttribute('title'), english ? 'New project' : '新建项目');
    assert.equal(await section.getByRole('button', { name: english ? 'New project' : '新建项目', exact: true }).count(), 1);
    await disclosure.click();
    await create.click();
    await preferred.locator('option[value="host-0"]').waitFor({ state: 'attached' });
    assert.equal(await preferred.locator('option').first().textContent(), english ? 'Automatic (no preference)' : '自动选择（不指定）');
    assert.equal(await preferred.inputValue(), '');
    assert.equal(await preferred.locator('option[value="stale-guest"]').count(), 0);
    await repo.fill('https://github.com/Acme/Trinity-Alpha.git');
    await expectDetails('Trinity-Alpha', 'trinity-alpha');
    await repo.fill('https://dev.azure.com/Acme/My%20Project/_git/Review%20Portal');
    await expectDetails('Review Portal', 'review-portal');
    assert.ok(await inBounds());
    await capture('create-suggested');
    await repo.fill('https://dev.azure.com/Acme/My%20Project/_git/');
    await expectDetails('', '');
    await repo.fill(`Acme/${'A'.repeat(65)}-Tail`);
    await expectDetails(`${'A'.repeat(65)}-Tail`, 'a'.repeat(64));
    await repo.fill('');
    await expectDetails('', '');

    await repo.fill('https://github.com/Acme/Platform.git');
    await name.fill('');
    await repo.fill('Acme/Fallback-Repo');
    await expectDetails('', 'fallback-repo');
    await name.fill('Néw project fixture');
    await repo.fill('https://github.com/Acme/Platform.git');
    await expectDetails('Néw project fixture', 'new-project-fixture');
    assert.equal(await matches.getAttribute('label'), english ? 'Matching hosts' : '匹配的宿主机');
    assert.deepEqual(await matches.locator('option').evaluateAll((options) => options.map((option) => option.value)), ['host-0']);
    await preferred.selectOption('host-0');
    await repo.fill('acme/unknown');
    await dialog.getByText(/No host reports a workspace|没有宿主机上报此仓库/).waitFor();
    assert.equal(await preferred.inputValue(), 'host-0');
    await repo.fill('https://dev.azure.com/Acme/My%20Project/_git/Hub');
    assert.deepEqual(await matches.locator('option').evaluateAll((options) => options.map((option) => option.value)), ['host-2']);
    assert.match(await matches.textContent(), /Offline|离线/);
    await slug.fill('custom-slug');
    await name.fill('New project fixture');
    await repo.fill('https://github.com/Acme/Platform.git');
    await expectDetails('New project fixture', 'custom-slug');
    await repo.press('Tab');
    assert.ok(await preferred.evaluate((el) => el === document.activeElement && getComputedStyle(el).outlineWidth === '2px'));
    assert.ok(await inBounds());
    await capture('create');
    await dialog.getByRole('button', { name: english ? 'Save' : '保存', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(created.defaultHostId, 'host-0');
    assert.equal(created.slug, 'custom-slug');
    await create.click();
    await expectDetails('', '');
    await slug.fill('keep-this-slug');
    await repo.fill('Acme/Another-Repo');
    await expectDetails('Another-Repo', 'keep-this-slug');
    await dialog.getByRole('button', { name: /^(关闭|Close)$/ }).click();
    if (english) await page.locator('#sidebar-language-btn').click();
    await disclosure.click();
    await platform.click();
    await page.waitForURL((url) => url.searchParams.get('session') === 's_coord');
    assert.equal(bindings, 1);
    assert.equal(await page.locator('.project-dialog[open]').count(), 0);
    assert.equal(await section.locator('[aria-current=true]').count(), 1);
    assert.equal(await page.locator('#project-inbox-badge').isVisible(), false, 'project-inbox-badge does not duplicate work-order red dot');
    await capture('chat');
    await page.getByRole('button', { name: '项目决策收件箱' }).click();
    await dialog.getByRole('tab', { name: /待你拍板.*1/ }).waitFor();
    await dialog.getByRole('tab', { name: /自动推进中/ }).waitFor();
    await dialog.getByRole('tab', { name: /静默验收摘要/ }).waitFor();
    assert.equal(await dialog.getByText('Unrelated approval').count(), 0);
    assert.equal(await dialog.locator('img').count(), 0);
    assert.equal(await dialog.locator('[data-bulk-resolve], .inbox-select').count(), 0);
    assert.ok(scopedReads > 0 && await inBounds());
    await capture('inbox');
    await dialog.locator('[data-decision-action=resolve]').click();
    await dialog.getByRole('tab', { name: /待你拍板.*0/ }).waitFor();
    assert.equal(decisions, 1);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('button', { name: '项目记忆' }).click();
    await dialog.getByText('继承的全局记忆（只读）', { exact: true }).click();
    await dialog.getByText('Global preference', { exact: true }).waitFor();
    assert.equal(await dialog.locator('details button').count(), 0);
    await dialog.locator('[name=scope]').selectOption('repo:acme/docs');
    await dialog.locator('[name=title]').fill('Docs convention');
    await dialog.locator('[name=content]').fill('Use examples.');
    await dialog.getByRole('button', { name: '新增记忆' }).click();
    await dialog.getByText('Docs convention', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: '编辑记忆' }).click();
    await dialog.locator('[name=content]').fill('Use tested examples.');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.getByText('Use tested examples.', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: '置顶', exact: true }).click();
    await dialog.getByRole('button', { name: '取消置顶', exact: true }).waitFor();
    assert.ok(await inBounds());
    assert.ok(await dialog.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.querySelector('header button').getBoundingClientRect().top >= el.getBoundingClientRect().top;
    }), 'the close button remains reachable after scrolling the memory panel');
    await capture('memory');
    await dialog.getByRole('button', { name: '归档', exact: true }).click();
    await dialog.getByText('Docs convention', { exact: false }).waitFor({ state: 'hidden' });
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    const leadSettings = page.locator('#project-settings-btn');
    await leadSettings.click();
    await page.locator('#chat-role-badge[data-hub-role="lead"]').waitFor();
    const card = dialog.getByRole('listitem').filter({ hasText: 'Matching fixture host' });
    await card.getByText('内存 47%', { exact: true }).waitFor();
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), true);
    const currentHost = dialog.locator('#lead-settings-host .coordinator-current-host');
    await currentHost.getByText(/未匹配主仓库工作区/).waitFor();
    assert.equal(await currentHost.getAttribute('data-state'), 'warning');
    const switchHost = dialog.getByRole('button', { name: '切换宿主', exact: true });
    assert.ok((await switchHost.boundingBox()).y < 275, 'host switch is on the first screen');
    assert.ok((await preferred.boundingBox()).height >= 36, 'host selector is a full-size touch target');
    await capture('lead-host-warning');
    assert.equal(await preferred.inputValue(), 'retired-host');
    assert.match(await preferred.locator('option:checked').textContent(), /不在当前宿主机列表中/);
    await dialog.locator('[name=name]').fill('Platform edited');
    const policy = dialog.getByRole('combobox', { name: '允许 Project Lead 本机直接编辑/运行命令' });
    assert.equal(await policy.inputValue(), 'orchestrate_only');
    await policy.selectOption('allow_local_edit');
    await policy.scrollIntoViewIfNeeded();
    await capture('local-edit-settings');
    assert.equal(await repo.evaluate((el) => getComputedStyle(el).fontSize), touch ? '16px' : '14px');
    assert.ok(await repo.evaluate((el) => el.readOnly));
    assert.ok(await inBounds());
    await capture('settings');
    const save = dialog.getByRole('button', { name: '保存', exact: true });
    const remove = dialog.getByRole('button', { name: '删除项目', exact: true });
    assert.ok(await remove.evaluate((el) => {
      const modal = el.closest('dialog');
      const scroll = modal.querySelector('.sm-modal-body');
      const header = modal.querySelector('.modal-header');
      scroll.scrollTop = scroll.scrollHeight;
      return header.getBoundingClientRect().bottom <= scroll.getBoundingClientRect().top + 1
        && !el.parentElement.querySelector('[type=submit]');
    }), 'header stays reachable and delete is separate from save');
    await save.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(project.defaultHostId, 'retired-host');
    assert.equal(project.leadLocalEditPolicy, 'allow_local_edit');
    const chip = page.getByRole('checkbox', { name: '本轮允许本机执行' });
    assert.equal(await chip.isVisible(), false);
    await leadSettings.click();
    assert.equal(await policy.inputValue(), 'allow_local_edit');
    await policy.selectOption('orchestrate_only');
    await card.getByRole('button', { name: '设为首选' }).click();
    await dialog.getByText('配置已保存，下轮对话生效。', { exact: true }).waitFor();
    assert.equal(await preferred.inputValue(), 'host-0');
    if (width === 360) {
      failHostRefresh = true;
      await dialog.getByRole('button', { name: '刷新', exact: true }).click();
      await dialog.getByRole('status').getByText(/Fixture host refresh failed/).waitFor();
      assert.equal(await preferred.inputValue(), 'host-0');
      failHostRefresh = false;
      await dialog.getByRole('button', { name: '刷新', exact: true }).click();
      await dialog.getByText(/Fixture host refresh failed/).waitFor({ state: 'hidden' });
      deferPlacementOnce = true;
      await save.click();
      await dialog.getByText(/项目已保存，但未能切换宿主/).waitFor();
    }
    await save.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(project.defaultHostId, 'host-0');
    assert.equal(new URL(page.url()).searchParams.get('session'), 's_coord');
    assert.ok(chatLedgerReads > 0);
    hosts.push({ ...matchingHost, hostId: 'host-next', displayName: 'Second matching host' });
    await leadSettings.click();
    await dialog.getByRole('listitem').filter({ hasText: 'Second matching host' }).getByText('内存 47%').waitFor();
    await preferred.selectOption('host-next');
    await switchHost.click();
    await currentHost.getByText(/Second matching host.*可执行/).waitFor();
    const switchedQueueItem = page.locator('#queue-list').getByText('Queued after host switch', { exact: true });
    await switchedQueueItem.waitFor({ state: 'attached' });
    assert.equal(session.hostId, 'host-next');
    assert.equal(project.defaultHostId, 'host-0', 'a chat-only switch does not overwrite the preferred host');
    await preferred.selectOption('');
    await switchHost.click();
    await currentHost.getByText(/Matching fixture host.*可执行/).waitFor();
    await switchedQueueItem.waitFor({ state: 'detached' });
    assert.deepEqual(hostRequests.map(({ hostId }) => hostId), ['host-next', '']);
    assert.equal(await dialog.getByRole('button', { name: '压缩上下文', exact: true }).count(), 0);
    await dialog.getByRole('button', { name: '重置并交接新会话', exact: true }).waitFor();
    const rollover = dialog.getByRole('button', { name: '开启新阶段', exact: true });
    await rollover.waitFor();
    const [openedHistory] = await Promise.all([
      page.waitForResponse((response) => session?.sessionId !== 's_coord'
        && new URL(response.url()).pathname === `/api/sessions/${session?.sessionId}/messages`),
      rollover.click(),
    ]);
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(openedHistory.status(), 200);
    await page.waitForURL((url) => session?.sessionId !== 's_coord' && url.searchParams.get('session') === session?.sessionId);
    const successorId = session.sessionId;
    const divider = page.locator('.context-reset-divider');
    const previous = divider.getByRole('button', { name: '回看上一阶段', exact: true });
    await previous.waitFor();
    await page.waitForLoadState('networkidle');
    const [reloadedHistory] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === `/api/sessions/${successorId}/messages`),
      page.reload(),
    ]);
    assert.equal(reloadedHistory.status(), 200);
    await divider.getByText('已开启新阶段并交接项目上下文。旧阶段仍可回看。').waitFor();
    await page.waitForLoadState('networkidle');
    await capture('reloaded-phase');
    await previous.click();
    const archive = page.locator('#sm-archived-phase');
    await archive.waitFor();
    await page.getByText(transcript, { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('session'), 's_coord');
    assert.equal(await page.locator('#composer-wrap').isVisible(), false);
    assert.equal(await archive.getByRole('button', { name: '上一阶段', exact: true }).count(), 0);
    await page.waitForLoadState('networkidle');
    await capture('archived-phase');
    await archive.getByRole('button', { name: '返回当前会话' }).click();
    await previous.waitFor();
    assert.equal(new URL(page.url()).searchParams.get('session'), successorId);
    assert.deepEqual(phaseRequests, [{ action: 'rollover', fromSessionId: 's_coord' }]);
    await page.waitForLoadState('networkidle');
    await chip.waitFor();
    assert.equal(await chip.isChecked(), false);
    assert.ok((await page.locator('#project-local-edit-once').boundingBox()).height >= 36);
    await chip.check();
    const prompt = page.locator('#prompt-input');
    await prompt.fill('One local turn');
    await capture('local-edit-once');
    const send = page.locator('#send-btn');
    const [submission] = await Promise.all([
      page.waitForRequest((request) => new URL(request.url()).pathname === `/api/sessions/${successorId}/turns`),
      send.click(),
    ]);
    assert.equal(submission.postDataJSON().allowLocalEditOnce, true);
    assert.equal(await chip.isChecked(), false, 'reset before the dispatch response');
    releaseTurn();
    await page.getByText('本轮已允许本机执行', { exact: true }).waitFor();
    await page.locator('#stop-btn').waitFor();
    await prompt.fill('Next turn without local permission');
    await page.locator('#steer-btn').waitFor();
    assert.ok(await page.locator('.composer-toolbar').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await capture('local-edit-streaming');
    const [next] = await Promise.all([
      page.waitForRequest((request) => request.method() === 'POST'
        && new URL(request.url()).pathname === `/api/sessions/${successorId}/queue`),
      send.click(),
    ]);
    assert.equal(Object.hasOwn(next.postDataJSON(), 'allowLocalEditOnce'), false);
    if (touch) await page.locator('#menu-btn').tap();
    await disclosure.click();
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'false', 'an active coordinator can be manually folded');
    const [chiefHistory] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sessions/chief/messages'),
      page.locator('.sm-entry-btn').click(),
    ]);
    assert.equal(chiefHistory.status(), 200);
    await chiefHistory.finished();
    await page.waitForURL((url) => url.searchParams.get('session') === 'chief');
    assert.equal(await chip.isVisible(), false);
    if (english) {
      await page.locator('#sidebar-language-btn').evaluate((element) => element.click());
    }
    await page.locator('#sm-policy-btn').click();
    const settingsModal = page.locator('#sm-policy-modal[open][data-scope=chief]');
    await settingsModal.getByRole('heading', { name: english ? 'Chief settings' : '赛博智囊配置' }).waitFor();
    const chiefHost = settingsModal.locator('#sm-settings-host-select option[value="host-0"]');
    assert.match(await chiefHost.textContent(), english ? /Push-ready workspace.*PR-ready workspace.*RAM 47%/ : /工作区可推送.*工作区可创建 PR.*内存 47%/);
    await settingsModal.locator('#sm-settings-host-hint .project-host-badge[data-tone="positive"]').waitFor();
    await settingsModal.getByRole('heading', { name: english ? 'Managed Projects' : '管辖项目' }).waitFor();
    await settingsModal.getByRole('combobox', { name: english ? 'Review phase history' : '回看历史阶段' }).waitFor();
    await settingsModal.getByText(english ? 'Destructive Git operations' : '破坏性 Git 操作', { exact: true }).waitFor();
    assert.ok(await inBounds());
    await capture('chief-settings');
    await settingsModal.getByRole('button', { name: /Platform edited.*acme\/platform/ }).click();
    await page.waitForURL((url) => url.searchParams.get('session') === successorId);
    await page.getByText('One local turn', { exact: true }).waitFor();
    if (english) await page.locator('#sidebar-language-btn').evaluate((element) => element.click());
    await page.goto(`${site.url}/?session=${successorId}`);
    await previous.waitFor();
    await page.waitForLoadState('networkidle');
    if (touch) await page.locator('#menu-btn').tap();
    const selected = section.locator('.project-list-item[aria-current="true"]');
    await selected.waitFor();
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'true', 'entering the coordinator unfolds Projects');
    for (const theme of ['tech', 'business', 'playful']) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      await checkCurrent(page, '.project-list-item');
      const settings = selected.locator('..').locator('.project-row-settings');
      await selected.press('Tab');
      assert.deepEqual(await settings.evaluate(async (el) => {
        await Promise.all(el.getAnimations().map(a => a.finished.catch(() => {})));
        return [el.matches(':focus-visible'), getComputedStyle(el).opacity];
      }), [true, '1']);
      assert.equal((await settings.boundingBox()).width, 28);
    }
    await capture('sidebar');
    if (touch) await page.locator('#sidebar-close-btn').tap();
    await leadSettings.click();
    const history = dialog.getByRole('combobox', { name: '回看历史阶段' });
    await history.locator('option[value="s_coord"]').waitFor({ state: 'attached' });
    await history.selectOption('s_coord');
    await archive.waitFor();
    await archive.getByRole('button', { name: '返回当前会话' }).click();
    await leadSettings.click();
    const carryQueue = width === 390;
    if (carryQueue) {
      await store.updateSession(successorId, { queuedTurns: [
        { id: 'q_first', prompt: 'First carried input', createdBy: 'probe' },
        { id: 'q_second', prompt: 'Second carried input', createdBy: 'probe' },
      ] });
    }
    await dialog.getByRole('button', { name: '重置并交接新会话', exact: true }).click();
    await dialog.getByRole('checkbox', { name: /自动将.*待发送/ }).setChecked(carryQueue);
    await dialog.getByRole('button', { name: '确认重置并交接', exact: true }).click();
    await page.waitForURL((url) => url.searchParams.get('session') === session?.sessionId && session.sessionId !== successorId);
    assert.deepEqual(phaseRequests.at(-1), { action: 'reset', fromSessionId: successorId, carryQueue });
    if (carryQueue) {
      const queueList = page.locator('#queue-list');
      await queueList.getByText('Second carried input', { exact: true }).waitFor();
      assert.equal(await queueList.getByText('First carried input', { exact: true }).count(), 0, 'dispatched input is no longer queued');
    }
    assert.deepEqual(expectedErrors, width === 360 ? [503] : []);
    assert.deepEqual(errors, []);
    assert.deepEqual(site.unexpected, []);
  });
}

for (const [width, touch] of [[1280, false], [360, true]]) {
  test(`real browser: work-order execution stays out of the sidebar and opens by card or URL at ${width}px`, { timeout: 60000 }, async t => {
    const site = await serveLocalSite({ bootstrap: true }); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: touch, isMobile: touch,
      locale: 'zh-CN', reducedMotion: 'reduce' });
    page.setDefaultTimeout(8000);
    const workOrderId = 'order';
    const updatedAt = new Date().toISOString();
    const base = { hostId: 'worker', workspaceId: 'repo', updatedAt };
    const execution = { ...base, sessionId: 'execution', title: 'Worker execution',
      workOrderId, workOrderRoomId: 'sm', sourceSessionId: 'sm', sourceSessionTitle: 'Super Master' };
    const sessions = [execution,
      { ...execution, sessionId: 'native-bound', title: 'Bound execution', dshSessionId: 'native-execution' },
      { ...execution, sessionId: 'loose-execution', title: 'Loose execution', workspaceId: '' },
      { ...base, sessionId: 'chat', title: '[派单] ordinary chat' },
      { ...base, sessionId: 'room', kind: 'room', title: 'Project Group', participants: ['worker'] },
      { ...base, sessionId: 'sm', isSuperMaster: true, memberId: 'probe', title: 'Super Master' },
    ];
    const order = { workOrderId, roomId: 'sm', ownerKind: 'super_master', title: 'Dispatched work', status: 'running',
      bucket: 'running', targetSessionId: 'execution', createdAt: updatedAt, updatedAt };
    const assistant = (messageId, content) => ({ messageId, role: 'assistant', content, createdAt: updatedAt });
    const history = {
      chat: [assistant('chat-reply', 'Ordinary reply')],
      sm: [{ messageId: 'dispatch', role: 'system', content: order.title, createdAt: updatedAt,
        workOrderMeta: { workOrderId, title: order.title, status: 'running' } }],
      execution: [{ messageId: 'instruction', role: 'user', content: 'Original dispatch instructions', createdAt: updatedAt },
        assistant('delivery', 'Full worker delivery')],
    };
    await page.route('**/api/**', route => {
      const { pathname } = new URL(route.request().url());
      const json = (body) => route.fulfill({ json: body });
      if (pathname === '/api/auth/me') return json({ authenticated: true, member: { memberId: 'probe', role: 'owner' } });
      if (pathname === '/api/projects') return json({ projects: [] });
      if (pathname === '/api/hosts') return json({ hosts: [{
        hostId: 'worker', displayName: 'Worker', adapterType: touch ? 'copilot-cli' : 'dsh', online: true,
        workspaceTree: [{ workspaceId: 'repo', title: 'Repo', sessions: [{ sessionId: 'native-execution', title: 'Native execution', updatedAt }] }],
      }] });
      if (pathname === '/api/sessions') return json({ memberId: 'probe', sessions });
      if (pathname === '/api/pubsub/negotiate') return json({ mode: 'polling' });
      if (pathname === '/api/super-master/work-orders') return json({ workOrders: [order], hasMore: false, total: 1, offset: 0 });
      const [, id, endpoint] = pathname.match(/^\/api\/sessions\/([^/]+)\/(messages|queue)$/) || [];
      if (endpoint === 'messages') return json({ session: sessions.find(session => session.sessionId === id), messages: history[id] || [] });
      if (endpoint === 'queue') return json({ sessionId: id, queuedTurns: [], queueVersion: 1 });
      return json({});
    });

    const sidebar = page.locator('#sidebar');
    const showSidebar = async () => { if (touch) await page.locator('#menu-btn').tap(); };
    const checkSidebar = async () => {
      const machinesBtn = sidebar.locator('[data-sidebar-disclosure="machines"]');
      if (await machinesBtn.getAttribute('aria-expanded') !== 'true') await machinesBtn.click();
      await sidebar.getByText('[派单] ordinary chat', { exact: true }).waitFor();
      assert.equal(await sidebar.getByText(/(?:Worker|Bound|Loose|Native) execution/).count(), 0);
      await sidebar.locator('[data-sidebar-disclosure="rooms"]').click();
      await sidebar.getByText('Project Group', { exact: true }).waitFor();
      assert.equal(await sidebar.getByText(/(?:Worker|Bound|Loose|Native) execution/).count(), 0);
      await machinesBtn.click();
      await sidebar.locator('.sm-entry-btn').waitFor();
    };
    const checkHistory = async () => {
      await page.getByText('Original dispatch instructions', { exact: true }).waitFor();
      await page.getByText('Full worker delivery', { exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('session'), 'execution');
      assert.ok(await page.locator('#prompt-input').isEnabled(), 'execution uses the existing composer behavior');
      assert.ok(await page.locator('#send-btn').isEnabled());
    };

    await page.goto(site.url);
    await page.getByText('Ordinary reply', { exact: true }).waitFor();
    await showSidebar();
    await checkSidebar();
    await sidebar.locator('.sm-entry-btn').click();
    await page.getByRole('button', { name: '查看派单详情 →', exact: true }).click();
    await page.getByRole('button', { name: '打开执行会话', exact: true }).click();
    await checkHistory();

    await page.goto(`${site.url}/?session=execution`);
    await checkHistory();
    await showSidebar();
    await checkSidebar();
    await page.goto(site.url);
    await page.getByText('Ordinary reply', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('session'), 'chat', 'the saved execution does not become the default');
    assert.deepEqual(site.unexpected, []);
  });
}

const spread = values => Math.max(...values) - Math.min(...values);
async function checkLayout(page) {
  const heads = await page.locator(header).evaluateAll(nodes => nodes.map(node => {
    const box = cls => node.querySelector(cls).getBoundingClientRect();
    const c = box('.sidebar-section-chev'), i = box('.sidebar-section-icon'), t = box('.sidebar-section-title');
    return { label: node.textContent, chevron: c.x, icon: i.x, title: t.x, chevronSize: c.width, iconSize: i.width,
      font: getComputedStyle(node.querySelector('.sidebar-section-title')).fontSize,
      weight: getComputedStyle(node.querySelector('.sidebar-section-title')).fontWeight };
  }));
  assert.equal(heads.length, 6);
  assert.ok(heads.every(h => h.icon < h.title && h.title < h.chevron && h.chevronSize === 14 && h.iconSize === 15 && h.font === '13px' && h.weight === '600')
    && ['chevron', 'icon', 'title'].every(key => spread(heads.map(h => h[key])) <= 2),
  `six headings must share icon/title/trailing-chevron columns: ${JSON.stringify(heads)}`);

  // Verify ALL 8 top-level rows (Chief, 6 collapsible sections, Integrations) share flush-left icon & title columns
  const allTopRows = await page.evaluate(() => {
    const icons = [...document.querySelectorAll('.sm-entry-icon, .sidebar-section-icon, .integrations-entry-icon')].map(n => n.getBoundingClientRect().x);
    const labels = [...document.querySelectorAll('.sm-entry-label, .sidebar-section-title, .integrations-entry-label')].map(n => n.getBoundingClientRect().x);
    const heights = [...document.querySelectorAll('.sm-entry-btn, .sidebar-section-title-wrap, .integrations-entry-btn')].map(n => n.getBoundingClientRect().height);
    const expandedCount = document.querySelectorAll('.sidebar-section-title-wrap[aria-expanded="true"]').length;
    return { icons, labels, heights, expandedCount };
  });
  assert.equal(allTopRows.icons.length, 8, `expected 8 top-level rows (Chief + 6 sections + Integrations), got ${allTopRows.icons.length}`);
  assert.ok(spread(allTopRows.icons) <= 2, `all 8 top-level icons must align within 2px: ${JSON.stringify(allTopRows.icons)}`);
  assert.ok(spread(allTopRows.labels) <= 2, `all 8 top-level labels must align within 2px: ${JSON.stringify(allTopRows.labels)}`);
  assert.ok(allTopRows.heights.every(h => h >= 35), `all top-level rows must be >= 36px touch-friendly: ${JSON.stringify(allTopRows.heights)}`);
  assert.ok(allTopRows.expandedCount <= 1, `single-expand accordion must allow <= 1 expanded top-level section, got ${allTopRows.expandedCount}`);

  // Expand each section sequentially (verifying single-expand at every step) and verify first-level child alignment across sections
  const collectedXs = [];
  const collectedChevs = [];
  for (const [secKey, textSel, chevSel] of [
    ['machines', '.machine-group-name', '.machine-chevron'],
    ['rooms', '.room-list .tree-session-title', ''],
    ['games', '.game-entity-name', '.game-entity-chev > svg'],
  ]) {
    const btn = page.locator(`[data-sidebar-disclosure="${secKey}"]`);
    if (await btn.getAttribute('aria-expanded') !== 'true') await btn.click();
    assert.equal(await page.locator('.sidebar-section-title-wrap[aria-expanded="true"]').count(), 1, `only ${secKey} may be expanded`);
    collectedXs.push(...await page.locator(textSel).evaluateAll(nodes => nodes.map(n => ({ name: n.textContent, x: n.getBoundingClientRect().x }))));
    if (chevSel) {
      collectedChevs.push(...await page.locator(chevSel).evaluateAll(nodes => nodes.map(n => ({ cls: n.parentElement?.className || n.className, x: n.getBoundingClientRect().x, w: n.getBoundingClientRect().width }))));
    }
  }
  await page.locator('[data-sidebar-disclosure="machines"]').click();
  assert.ok(collectedXs.length === 7 && spread(collectedXs.map(n => n.x)) <= 2, `first-level text alignment: ${JSON.stringify(collectedXs)}`);
  assert.ok(collectedChevs.length >= 3 && collectedChevs.every(c => c.w === 14 && c.x < collectedXs[0].x) && spread(collectedChevs.map(c => c.x)) <= 2,
    `first-level leading chevron alignment: ${JSON.stringify(collectedChevs)}`);
  const clips = await page.evaluate(() => {
    const drawer = document.querySelector('.sidebar').getBoundingClientRect();
    const problems = [];
    if (document.documentElement.scrollWidth > innerWidth || drawer.left < -1 || drawer.right > innerWidth + 1) {
      problems.push({ viewport: innerWidth, document: document.documentElement.scrollWidth, drawer: [drawer.left, drawer.right] });
    }
    for (const el of document.querySelectorAll('.session-list,.sidebar-section-header,.project-list-row,.game-entity-row,.sidebar-section-title,.game-entity-name,.game-entity-count,.tree-session-time,.machine-group-count,.integrations-entry-btn')) {
      const box = el.getBoundingClientRect();
      if (box.width && (el.scrollWidth > el.clientWidth + 1 || box.left < drawer.left - 1 || box.right > drawer.right + 1)) problems.push(el.className);
    }
    return problems;
  });
  assert.deepEqual(clips, [], 'sidebar labels, counts and rows fit inside the drawer');
  const chips = await page.locator('.machine-group-count,.game-entity-count').evaluateAll(nodes => nodes.map(n => {
    const s = getComputedStyle(n); return [s.fontVariantNumeric, s.borderRadius, s.fontSize, s.backgroundColor];
  }));
  assert.ok(chips.length >= 2 && chips.every(c => c[0].includes('tabular-nums') && c[1] !== '0px' && c[1] === chips[0][1] && c[2] === chips[0][2]), `count capsules: ${JSON.stringify(chips)}`);
}

async function checkDisclosures(page, language) {
  for (const [section, count] of [['machines', 2], ['rooms', 1], ['games', 4]]) {
    const button = page.locator(`[data-sidebar-disclosure="${section}"]`);
    const badge = button.locator('.sidebar-section-count:visible');
    if (await button.getAttribute('aria-expanded') !== 'true') {
      await button.focus(); await page.keyboard.press('Enter');
    }
    assert.equal(await button.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('.sidebar-section-title-wrap[aria-expanded="true"]').count(), 1, `single-expand keeps only ${section} open`);
    assert.equal(await badge.count(), 0, `expanded ${section} needs no summary count`);
    await button.focus(); await page.keyboard.press('Enter');
    assert.equal(await button.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('.sidebar-section-title-wrap[aria-expanded="true"]').count(), 0, `collapsing ${section} leaves 0 open`);
    assert.equal(await badge.textContent(), String(count), `collapsed ${section} summarizes children`);
    await checkSidebarLanguage(page, language);
    await button.press('Enter');
    assert.equal(await button.getAttribute('aria-expanded'), 'true');
  }
  const rows = page.locator('.game-entity-row');
  assert.equal(await rows.nth(1).locator('button[aria-expanded]').count(), 0, 'game without matches has no false disclosure');
  await rows.first().locator('.game-entity-chev').click();
  assert.equal(await page.locator('.game-match-subitem').count(), 6);
  await checkSidebarLanguage(page, language);
  await rows.first().locator('.game-entity-chev').click();
  assert.equal(await page.locator('.game-match-subitem:visible').count(), 0);
}

async function checkCurrent(page, selector) {
  const selected = page.locator(current);
  assert.equal(await selected.count(), 1, 'exactly one current location');
  assert.equal(await selected.evaluate((el, selector) => el.matches(selector), selector), true, `expected selection at ${selector}`);
  const paint = await selected.evaluate(async el => {
    const wrapper = el.matches('.tree-session-item > .tree-session-row') ? el.parentElement : null;
    const target = wrapper || el;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(target.getAnimations().map(a => a.finished.catch(() => {})));
    const ref = document.createElement('span');
    ref.style.backgroundColor = `color-mix(in srgb, var(--accent) 12%, ${wrapper ? 'var(--surface)' : 'transparent'})`;
    ref.style.boxShadow = 'inset 2.5px 0 0 var(--accent)';
    target.append(ref);
    const styles = (node) => ['backgroundColor', 'boxShadow'].map(key => getComputedStyle(node)[key]);
    const result = { actual: styles(target), expected: styles(ref), inner: wrapper ? styles(el) : null };
    ref.remove(); return result;
  });
  assert.deepEqual(paint.actual, paint.expected, 'current location paints one 12% accent fill and inset 2.5px indicator');
  if (paint.inner) assert.deepEqual(paint.inner, ['rgba(0, 0, 0, 0)', 'none'], 'wrapper owns selection paint');
}

async function checkActions(page, touch) {
  const paint = node => {
    let opacity = 1;
    for (let el = node; el; el = el.parentElement) { const s = getComputedStyle(el); opacity *= s.opacity; if (s.visibility === 'hidden' || s.display === 'none') return 0; }
    return opacity;
  };
  for (const [rowSelector, open, selector] of [['.game-entity-row', '.game-entity-main', '.room-create-btn']]) {
    const row = page.locator(rowSelector).first(), action = row.locator(selector);
    if (touch) {
      await action.scrollIntoViewIfNeeded();
      const box = await action.boundingBox();
      assert.ok(box.width >= 36 && box.height >= 36 && await action.evaluate(paint) > 0, `touch ${selector}: ${JSON.stringify(box)}`);
      await action.tap({ trial: true }); // Real pointer actionability, not just a non-zero box.
    } else {
      await page.mouse.move(900, 200);
      await page.evaluate(() => document.activeElement.blur());
      await row.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished.catch(() => {}))); });
      assert.equal(await action.evaluate(paint), 0, `idle ${selector} must be quiet`);
      const label = row.locator('.tree-session-title,.game-entity-name');
      const idleWidth = (await label.boundingBox()).width;
      await row.hover();
      await row.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished.catch(() => {}))); });
      assert.ok(await action.evaluate(paint) > 0, `hover reveals ${selector}`);
      assert.equal((await label.boundingBox()).width, idleWidth, `revealing ${selector} cannot consume label width`);
      await page.mouse.move(900, 200);
      await row.locator(open).focus();
      await page.keyboard.press('Tab');
      assert.ok(await row.evaluate(el => el.contains(document.activeElement)), `Tab reaches a ${rowSelector} action`);
      await row.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished.catch(() => {}))); });
      assert.ok(await action.evaluate(paint) > 0, `focus-within reveals ${selector}`);
    }
  }
}

async function checkMachineNavigation(page, touch) {
  const { session, messages } = await page.evaluate(() => ({
    session: uxFixture.state.sessions.find(s => s.sessionId === 'history-1'), messages: uxFixture.state.messages,
  }));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/pubsub/negotiate') return route.fulfill({ json: { mode: 'polling' } });
    if (path === '/api/sessions/history-1/messages') return route.fulfill({ json: { messages, session } });
    if (path === '/api/sessions/history-1/queue') return route.fulfill({ json: { sessionId: 'history-1', queuedTurns: [], queueVersion: 1 } });
    return route.fallback();
  });
  const build = page.locator('.machines-section .tree-session-row').filter({ has: page.getByText('Build', { exact: true }) });
  await build.click();
  if (touch) {
    await page.waitForFunction(() => !document.querySelector('.sidebar').classList.contains('open'));
    await page.locator('#menu-btn').tap();
  }
  assert.equal(await build.getAttribute('aria-current'), 'true');
  await checkCurrent(page, '.tree-session-row');
}

async function checkGameNavigation(page, touch) {
  const games = await page.evaluate(() => uxFixture.state.gameRoom.games);
  await page.route('**/api/games', route => route.fulfill({ json: { games } }));
  const finalGame = { ...games.at(-1), seats: [], speeches: [], events: [], winner: 'civilian' };
  await page.route(`**/api/games/${finalGame.gameId}?*`, route => route.fulfill({ json: { game: finalGame, ttsEnabled: false } }));
  const showDrawer = async () => {
    if (touch && !await page.locator('.sidebar.open').count()) await page.locator('#menu-btn').tap();
  };
  await showDrawer();
  const gamesDisclosure = page.locator('[data-sidebar-disclosure="games"]');
  if (await gamesDisclosure.getAttribute('aria-expanded') !== 'true') await gamesDisclosure.click();
  const row = page.locator('.game-entity-row').first();
  if (!touch) await row.hover();
  await row.locator('.room-create-btn').click();
  await page.waitForFunction(() => uxFixture.state.gameRoom.gamesLoaded);
  await showDrawer();
  await checkCurrent(page, '.game-entity-main');
  const matchChev = row.locator('.game-entity-chev');
  if (await matchChev.getAttribute('aria-expanded') !== 'true') await matchChev.click();
  await page.locator('.game-match-subitem').filter({ hasText: finalGame.title }).click();
  await page.locator('.game-match-subitem[aria-current="true"]').waitFor({ state: 'attached' });
  await showDrawer();
  await checkCurrent(page, '.game-match-subitem');
}

for (const [width, height, touch, locale, initial] of [[1280, 800, false, 'en-US', 'en'], [390, 844, true, 'zh-TW', 'zh-CN']]) {
  test(`real browser: bilingual sidebar at ${width}×${height}: alignment, selection, actions and persisted language`, { timeout: 60000 }, async t => {
    const site = await serveLocalSite(); t.after(() => site.close());
    const browser = await launchBrowser(); t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch, locale, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    let ownerProjects = [];
    await page.route('**/api/projects', route => route.fulfill({ json: { projects: ownerProjects } }));
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.stack));
    await page.goto(site.url); await seed(page, touch);
    const projectsDisclosure = page.locator('[data-sidebar-disclosure="projects"]');
    await projectsDisclosure.click();
    await page.getByText(initial === 'en' ? 'Use + to create a project' : '点 + 新建项目', { exact: true }).waitFor();
    await projectsDisclosure.click();
    ownerProjects = [
      { projectId: 'flight', name: projectTitle, primaryRepo: projectRepo },
    ];
    assert.equal(await page.evaluate(() => matchMedia('(hover: none)').matches), touch);
    await checkLayout(page); await checkCopy(page, initial); await checkCurrent(page, '.tree-session-row');
    const sm = await page.locator('.sm-entry-btn').evaluate(el => { const s = getComputedStyle(el); return [s.borderTopWidth,s.borderRightWidth,s.borderBottomWidth,s.borderLeftWidth,s.boxShadow]; });
    assert.deepEqual(sm, ['0px','0px','0px','0px','none'], 'inactive Super Master has no permanent outline');
    const smIcon = await page.locator('.super-master-section .sm-entry-icon')
      .evaluate(el => [...el.children].map(c => c.tagName.toLowerCase()));
    assert.deepEqual(smIcon, ['circle', 'polygon'], 'Super Master keeps its compass icon');
    assert.equal(await page.locator('.favorites-section').count(), 1);
    const dots = await page.locator('.machine-status-dot.online').evaluateAll(nodes => nodes.map(n => {
      const s = getComputedStyle(n), r = n.getBoundingClientRect(); return [r.width, r.height, s.backgroundColor];
    }));
    assert.equal(dots.length, 2, 'two online machines');
    assert.ok(dots.every(([w,h,bg]) => w === 6 && h === 6 && bg !== 'rgba(0, 0, 0, 0)'), `6px solid active dots: ${JSON.stringify(dots)}`);
    await page.locator('[data-sidebar-disclosure="games"]').click();
    await checkActions(page, touch);
    await checkDisclosures(page, initial);
    const rooms = page.locator('[data-sidebar-disclosure="rooms"]');
    await rooms.click();
    assert.equal(await rooms.getAttribute('aria-expanded'), 'true');
    await rooms.click();
    assert.equal(await rooms.getAttribute('aria-expanded'), 'false');
    const before = await page.locator('#messages').innerText();
    await page.evaluate(() => { document.querySelector('#prompt-input').value = 'Keep my draft'; });
    const next = initial === 'en' ? 'zh-CN' : 'en';
    await page.locator('#sidebar-language-btn').click();
    assert.equal(await rooms.getAttribute('aria-expanded'), 'false', 'language change preserves disclosure');
    assert.equal(await page.locator('#messages').innerText(), before, 'language change preserves chat');
    assert.equal(await page.locator('#prompt-input').inputValue(), 'Keep my draft');
    await page.locator('[data-sidebar-disclosure="machines"]').click();
    await checkCopy(page, next); await checkCurrent(page, '.tree-session-row');
    await checkLayout(page);
    await page.reload(); await seed(page, touch); await checkCopy(page, next);
    await checkMachineNavigation(page, touch);
    await checkGameNavigation(page, touch);

    // Integrations renders in the unified right-pane workspace (not a modal), shares sidebar chrome, and owns single aria-current
    await page.route('**/api/devices', route => route.fulfill({ json: { devices: [] } }));
    const integrationsBtn = page.locator('#integrations-entry-btn');
    await integrationsBtn.click();
    await page.locator('#integrations-view').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#integrations-modal-backdrop').count(), 0, 'Integrations must not render as a modal backdrop');
    assert.equal(await page.locator('#messages-stage').isVisible(), false, 'active workspace pane hides chat body');
    assert.equal(await page.locator('.chat-main').evaluate(el => el.classList.contains('is-workspace-pane')), true);
    if (!touch) {
      const splitCheck = await page.evaluate(() => {
        const sb = document.getElementById('sidebar').getBoundingClientRect();
        const pane = document.getElementById('integrations-view').getBoundingClientRect();
        return { sbWidth: sb.width, paneLeft: pane.left, sbRight: sb.right, paneWidth: pane.width };
      });
      assert.ok(splitCheck.sbWidth >= 240 && splitCheck.paneLeft >= splitCheck.sbRight - 2 && splitCheck.paneWidth >= 400,
        `desktop Integrations must use left-right split layout: ${JSON.stringify(splitCheck)}`);
    } else {
      await page.locator('#menu-btn').tap();
      await page.waitForFunction(() => document.querySelector('#sidebar')?.classList.contains('open'));
    }
    assert.equal(await integrationsBtn.getAttribute('aria-current'), 'true');
    assert.equal(await page.locator('.sidebar [aria-current="true"]').count(), 1, 'Integrations owns sole active mark across sidebar');
    if (touch) {
      await page.locator('#sidebar-close-btn').click();
      await page.waitForFunction(() => !document.querySelector('#sidebar')?.classList.contains('open'));
    }
    await page.locator('#integrations-close-btn').click();
    await page.locator('#integrations-view').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#messages-stage').isVisible(), true, 'closing Integrations restores chat');
    if (touch) {
      await page.locator('#menu-btn').tap();
      await page.waitForFunction(() => document.querySelector('#sidebar')?.classList.contains('open'));
    }
    assert.equal(await integrationsBtn.getAttribute('aria-current'), null);

    // Re-enter Game Room so fold-all exercises active Game Room + single-expand accordion
    await checkGameNavigation(page, touch);

    const foldAllBtn = page.locator('#sidebar-fold-all-btn');
    const projectRows = page.locator('.project-list-row:visible');
    const machinesDisclosure = page.locator('[data-sidebar-disclosure="machines"]');
    const roomsDisclosure = page.locator('[data-sidebar-disclosure="rooms"]');
    const gamesDisclosure = page.locator('[data-sidebar-disclosure="games"]');
    const expectedLabel = (key) => page.evaluate((k) => window.SidebarI18n.t(k), key);

    // Opening Projects under single-expand automatically collapses Games (and keeps <= 1 expanded)
    await projectsDisclosure.click();
    await projectRows.first().waitFor();
    assert.equal(await page.locator('.sidebar-section-title-wrap[aria-expanded="true"]').count(), 1, 'single-expand collapses Games when Projects opens');
    assert.equal(await gamesDisclosure.getAttribute('aria-expanded'), 'false');
    assert.equal(await roomsDisclosure.getAttribute('aria-expanded'), 'false');
    assert.equal(await machinesDisclosure.getAttribute('aria-expanded'), 'false');
    const repo = projectRows.locator('.project-row-repo');
    assert.equal(await repo.textContent(), projectRepo.replace('dev.azure.com/', '').replace('%20', ' '));
    assert.equal(await repo.getAttribute('title'), projectRepo);
    for (const text of ['.project-row-name', '.project-row-repo']) {
      const size = await projectRows.locator(text).evaluate(el => {
        const style = getComputedStyle(el), row = el.closest('.project-list-row');
        const settings = row.querySelector('.project-row-settings');
        return { nowrap: style.whiteSpace, ellipsis: style.textOverflow, overflow: style.overflow, fontSize: style.fontSize,
          clipped: el.scrollWidth > el.clientWidth, fits: row.scrollWidth <= row.clientWidth + 1
            && el.getBoundingClientRect().right <= settings.getBoundingClientRect().left };
      });
      assert.deepEqual(size, { nowrap: 'nowrap', ellipsis: 'ellipsis', overflow: 'hidden', fontSize: text.endsWith('name') ? '13px' : '11px',
        clipped: true, fits: true });
    }
    // Non-active Projects is open while Game Room is active -> Stage 1 is collapse-others
    assert.equal(await foldAllBtn.getAttribute('aria-label'), await expectedLabel('collapseOthers'));

    await foldAllBtn.click();
    assert.equal(await projectsDisclosure.getAttribute('aria-expanded'), 'false', 'Stage 1 collapses non-active Projects');
    assert.equal(await projectRows.count(), 0);
    assert.equal(await projectsDisclosure.locator('.sidebar-section-count').textContent(), '1');
    assert.equal(await roomsDisclosure.getAttribute('aria-expanded'), 'false', 'Stage 1 keeps non-active Rooms collapsed');
    assert.equal(await machinesDisclosure.getAttribute('aria-expanded'), 'false', 'Stage 1 keeps non-active Machines collapsed');
    assert.equal(await gamesDisclosure.getAttribute('aria-expanded'), 'true', 'Stage 1 opens active Game Room path only');
    assert.equal(await page.locator('.game-room-nav-section .game-entity-list').count(), 1);
    assert.equal(await foldAllBtn.getAttribute('aria-label'), await expectedLabel('collapseAll'));

    await foldAllBtn.click();
    assert.equal(await gamesDisclosure.getAttribute('aria-expanded'), 'false', 'Stage 2 collapses active Game Room too');
    assert.equal(await page.locator('.game-room-nav-section .game-entity-list').count(), 0);
    assert.equal(await foldAllBtn.getAttribute('aria-label'), await expectedLabel('expandAll'));
    assert.equal(await page.evaluate(() => localStorage.getItem('hub_projects_fold_v1')), 'true');
    assert.equal(await page.evaluate(() => localStorage.getItem('hub_sidebar_expanded_section_v1')), 'none');

    // Persistence across reload (all collapsed state)
    await page.reload(); await seed(page, touch);
    assert.equal(await page.locator('.sidebar-section-title-wrap[aria-expanded="true"]').count(), 0, 'all-collapsed state persists across reload');
    assert.equal(await projectsDisclosure.getAttribute('aria-expanded'), 'false', 'collapsed Projects persists across reload');
    assert.equal(await projectRows.count(), 0);
    await projectsDisclosure.locator('.sidebar-section-count:text-is("1")').waitFor();

    // Expand All under single-expand opens ONLY the single active/default section (Machines)
    assert.equal(await foldAllBtn.getAttribute('aria-label'), await expectedLabel('expandAll'));
    await foldAllBtn.click();
    assert.equal(await page.locator('.sidebar-section-title-wrap[aria-expanded="true"]').count(), 1, 'Expand All preserves single-expand invariant');
    assert.equal(await machinesDisclosure.getAttribute('aria-expanded'), 'true', 'Expand All opens active Machines section');
    assert.equal(await projectsDisclosure.getAttribute('aria-expanded'), 'false');

    // Persistence across reload (single expanded Projects state)
    await projectsDisclosure.click();
    await projectRows.first().waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('hub_sidebar_expanded_section_v1')), 'projects');
    await page.reload(); await seed(page, touch);
    assert.equal(await page.locator('.sidebar-section-title-wrap[aria-expanded="true"]').count(), 1, 'single expanded section persists across reload');
    assert.equal(await projectsDisclosure.getAttribute('aria-expanded'), 'true', 'expanded Projects persists across reload');
    await projectRows.first().waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(site.unexpected, []);
  });
}

test('real browser: workspace shell transitions, Project Lead single-expand, and overlay Escape isolation (#1383)', { timeout: 60000 }, async (t) => {
  const site = await serveLocalSite(); t.after(() => site.close());
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.stack));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/projects') return route.fulfill({ json: { projects: [{ projectId: 'p1', name: 'Flight', primaryRepo: 'acme/flight', coordinatorSessionId: 'lead-1' }] } });
    if (p === '/api/hosts') return route.fulfill({ json: { hosts: [] } });
    if (p === '/api/devices') return route.fulfill({ json: { devices: [] } });
    if (p === '/api/decisions') return route.fulfill({ json: { decisions: [], summary: { totalPending: 0 } } });
    if (p === '/api/pubsub/negotiate') return route.fulfill({ json: { mode: 'polling' } });
    if (p.endsWith('/messages')) return route.fulfill({ json: { messages: [] } });
    if (p.endsWith('/queue')) return route.fulfill({ json: { queuedTurns: [], queueVersion: 1 } });
    if (p.endsWith('/work-orders')) return route.fulfill({ json: { workOrders: [], total: 0 } });
    return route.fulfill({ json: {} });
  });
  await page.goto(site.url);
  await seed(page, false);
  const getExpanded = () => page.evaluate(() => [...document.querySelectorAll('.sidebar-section-title-wrap[aria-expanded="true"]')].map((e) => e.dataset.sidebarDisclosure));

  // 1. Activating a Project Lead session while Machines/Rooms/Games is open keeps strictly 1 section expanded (['projects'])
  await page.evaluate(async () => {
    const { state, selectSession } = uxFixture;
    state.sessions.push(
      { sessionId: 'lead-1', hostId: 'host-0', sessionRole: 'project_coordinator', projectId: 'p1', title: 'Flight Lead', updatedAt: new Date().toISOString() },
      { sessionId: 'offline-chat', hostId: 'offline-host', title: 'Offline Chat', updatedAt: new Date().toISOString() },
    );
    state.hosts.push({ hostId: 'offline-host', displayName: 'Offline Agent', adapterType: 'copilot-cli', machine: 'OFFLINE-BOX', online: false, workspaceTree: [] });
    await selectSession('lead-1');
  });
  assert.deepEqual(await getExpanded(), ['projects'], 'Project Lead activation must collapse previous section before DOM mount');

  // Opening and closing Integrations while Project Lead is active & Machines is manually opened keeps strictly 1 section expanded
  await page.locator('[data-sidebar-disclosure="machines"]').click();
  assert.deepEqual(await getExpanded(), ['machines']);
  await page.locator('#integrations-entry-btn').click();
  await page.locator('#integrations-view').waitFor({ state: 'visible' });
  await page.locator('#integrations-close-btn').click();
  await page.locator('#integrations-view').waitFor({ state: 'hidden' });
  assert.deepEqual(await getExpanded(), ['machines'], 'closing Integrations must not re-expand Projects mid-render');

  // Switching to an offline-host session expands Machines and syncs DOM cleanly
  await page.locator('[data-sidebar-disclosure="rooms"]').click();
  assert.deepEqual(await getExpanded(), ['rooms']);
  await page.evaluate(async () => { await uxFixture.selectSession('offline-chat'); });
  assert.deepEqual(await getExpanded(), ['machines'], 'offline-host session activation must sync DOM to Machines');

  // 2. Game Room -> Integrations -> Close restores ordinary chat chrome (#chat-title, #model-select)
  await page.evaluate(async () => { await uxFixture.selectSession('history-1'); });
  await page.locator('[data-sidebar-disclosure="games"]').click();
  await page.locator('.game-entity-main').first().click();
  await page.locator('#game-room-view').waitFor({ state: 'visible' });
  await page.locator('#integrations-entry-btn').click();
  await page.locator('#integrations-view').waitFor({ state: 'visible' });
  await page.locator('#integrations-close-btn').click();
  await page.locator('#integrations-view').waitFor({ state: 'hidden' });
  const ordinaryRestored = await page.evaluate(() => ({
    title: document.getElementById('chat-title').textContent,
    modelHidden: document.getElementById('model-select').classList.contains('hidden'),
    messagesHidden: document.getElementById('messages-stage').classList.contains('hidden'),
  }));
  assert.equal(ordinaryRestored.title, 'Build');
  assert.equal(ordinaryRestored.modelHidden, false, 'model picker must be restored after Game Room -> Integrations -> Close');
  assert.equal(ordinaryRestored.messagesHidden, false);

  // Game Room -> Devices -> Close restores ordinary chat chrome too
  await page.locator('.game-entity-main').first().click();
  await page.locator('#game-room-view').waitFor({ state: 'visible' });
  await page.evaluate(() => window.DeviceControlUi.open());
  await page.locator('#device-workspace-view').waitFor({ state: 'visible' });
  await page.locator('#device-control-popover').getByRole('button', { name: '关闭外设工作台', exact: true }).click();
  await page.locator('#device-workspace-view').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#chat-title').textContent(), 'Build');
  assert.equal(await page.locator('#model-select').evaluate((el) => el.classList.contains('hidden')), false);

  // Group Room -> Game Room -> Integrations -> Close restores room chrome (#room-subview-tabs, #room-members-btn)
  await page.evaluate(async () => { await uxFixture.selectSession('room'); });
  await page.locator('.game-entity-main').first().click();
  await page.locator('#game-room-view').waitFor({ state: 'visible' });
  await page.locator('#integrations-entry-btn').click();
  await page.locator('#integrations-view').waitFor({ state: 'visible' });
  await page.locator('#integrations-close-btn').click();
  await page.locator('#integrations-view').waitFor({ state: 'hidden' });
  const roomRestored = await page.evaluate(() => ({
    tabsHidden: document.getElementById('room-subview-tabs').classList.contains('hidden'),
    membersHidden: document.getElementById('room-members-btn').classList.contains('hidden'),
  }));
  assert.equal(roomRestored.tabsHidden, false, 'room subview tabs must be restored after Game Room -> Integrations -> Close');
  assert.equal(roomRestored.membersHidden, false);

  // 3. Escape closes only foreground native <dialog> or .modal-backdrop overlays while keeping #integrations-view open
  await page.locator('#integrations-entry-btn').click();
  await page.locator('#integrations-view').waitFor({ state: 'visible' });

  // 3a. Native <dialog> (New Project) over Integrations
  await page.locator('.project-section .room-create-btn').click();
  await page.locator('dialog.project-dialog[open]').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('dialog.project-dialog[open]').count(), 0, 'Escape must close foreground native <dialog>');
  assert.equal(await page.locator('#integrations-view').isVisible(), true, 'Integrations must remain open when Escape closes <dialog>');

  // 3b. Decision Inbox (.modal-backdrop) over Integrations
  await page.locator('#human-decisions-btn').click();
  await page.locator('#human-decisions-drawer-backdrop').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#human-decisions-drawer-backdrop').isVisible(), false, 'Escape must close Decision Inbox drawer');
  assert.equal(await page.locator('#integrations-view').isVisible(), true, 'Integrations must remain open when Escape closes Decision Inbox');

  // 3c. Admin Settings (.modal-backdrop) over Integrations
  await page.locator('#devices-btn').click();
  await page.locator('#admin-modal').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#admin-modal').isVisible(), false, 'Escape must close Settings modal');
  assert.equal(await page.locator('#integrations-view').isVisible(), true, 'Integrations must remain open when Escape closes Settings');

  // 3d. Next Escape with no foreground overlay closes Integrations back to chat cleanly
  await page.keyboard.press('Escape');
  await page.locator('#integrations-view').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#messages-stage').isVisible(), true);
  assert.deepEqual(errors, []);
  assert.deepEqual(site.unexpected, []);
});

test('real browser: cold-booted PWA loads Devices (including Mobile Robot) immediately without 30s wait, retries on expand, and clears on logout (#1615)', { timeout: 60000 }, async (t) => {
  const site = await serveLocalSite({ bootstrap: true }); t.after(() => site.close());
  const browser = await launchBrowser(); t.after(() => browser.close());
  const sampleDevices = [
    { deviceId: 'stackchan-1', kind: 'stackchan', displayName: 'StackChan', online: true, hardwareConnected: true, version: '0.1.0' },
    { deviceId: 'cam-1', kind: 'camera', displayName: 'Dell-7400 Camera', online: true, hardwareConnected: true, version: '0.1.0' },
    { deviceId: 'rover-dell-7400', kind: 'mobile_robot', displayName: '微雪越野小车', online: true, hardwareConnected: true, hardwareReachable: true, version: '0.1.0' },
  ];

  // 1) Cold boot at 360px & 1280px with frozen clock (30s poll never fires): Devices populate immediately via bootstrap()
  for (const [width, mobile] of [[360, true], [1280, false]]) {
    const context = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: mobile, isMobile: mobile, locale: 'en', serviceWorkers: 'block' });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.setDefaultNavigationTimeout(20_000);
      await page.clock.install();
      const errors = [];
      let deviceRequests = 0;
      let authenticated = true;
      let holdNextDevices = null;
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      await page.route('**/api/**', async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/api/auth/me') return route.fulfill({ json: authenticated ? { authenticated: true, member: { memberId: 'owner', role: 'owner' } } : { authenticated: false } });
        if (pathname === '/api/auth/logout') { authenticated = false; return route.fulfill({ json: { ok: true } }); }
        if (pathname === '/api/devices') {
          deviceRequests += 1;
          if (holdNextDevices) {
            const waiter = holdNextDevices;
            holdNextDevices = null;
            waiter.onHit?.();
            await waiter.promise;
          }
          return route.fulfill({ json: { devices: sampleDevices } });
        }
        if (pathname === '/api/projects') return route.fulfill({ json: { projects: [] } });
        if (pathname === '/api/hosts') return route.fulfill({ json: { hosts: [] } });
        if (pathname === '/api/sessions') return route.fulfill({ json: { sessions: [], favorites: { memberId: 'owner', revision: 0, items: [] } } });
        if (pathname === '/api/pubsub/negotiate') return route.fulfill({ json: { mode: 'polling' } });
        return route.fulfill({ json: {} });
      });

      await page.goto(site.url);
      await page.locator('#app-view').waitFor({ state: 'visible' });
      if (mobile) await page.locator('#menu-btn').click();
      const devicesToggle = page.locator('[data-sidebar-disclosure="devices"]');
      await devicesToggle.waitFor({ state: 'visible' });

      // Before expanding Devices, bootstrap() must already have fetched /api/devices once and updated collapsed count to 3
      assert.equal(await devicesToggle.getAttribute('aria-expanded'), 'false', 'Devices starts collapsed on cold boot');
      await devicesToggle.locator('.sidebar-section-count').filter({ hasText: '3' }).waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => window.DeviceControlUi.getDevices().length), 3, 'bootstrap must populate all 3 devices before Devices is expanded');
      assert.equal(deviceRequests, 1, 'bootstrap must fetch /api/devices exactly once without waiting 30s');

      await devicesToggle.click();

      // All 3 device types including Mobile Robot must be visible immediately with 0s elapsed and zero redundant expand fetch
      await page.locator('.sidebar-device-type-group[data-device-type="mobile_robot"] .sidebar-device-row[data-device-id="rover-dell-7400"]').waitFor({ state: 'visible' });
      await page.locator('.sidebar-device-type-group[data-device-type="stackchan"] .sidebar-device-row[data-device-id="stackchan-1"]').waitFor({ state: 'visible' });
      await page.locator('.sidebar-device-type-group[data-device-type="camera"] .sidebar-device-row[data-device-id="cam-1"]').waitFor({ state: 'visible' });
      assert.equal(deviceRequests, 1, 'expanding already-populated Devices must not trigger a redundant /api/devices fetch');

      // Logout clears cached devices and fences any late pre-logout /api/devices response
      let releaseLate, markLateHit;
      const lateHit = new Promise((r) => { markLateHit = r; });
      holdNextDevices = { promise: new Promise((r) => { releaseLate = r; }), onHit: () => markLateHit() };
      await page.evaluate(() => { window.__lateRefresh = window.DeviceControlUi.refresh(); });
      await lateHit;
      await page.locator('#logout-btn').click();
      await page.locator('#login-view').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => window.DeviceControlUi.getDevices().length), 0, 'logout must clear cached devices');
      releaseLate();
      await page.evaluate(() => window.__lateRefresh);
      assert.equal(await page.evaluate(() => window.DeviceControlUi.getDevices().length), 0, 'late pre-logout /api/devices must not repopulate after logout');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }

  // 2) If initial /api/devices transiently fails on boot, expanding Devices immediately retries without waiting 30s
  const retryCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en', serviceWorkers: 'block' });
  try {
    const page = await retryCtx.newPage();
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(20_000);
    await page.clock.install();
    let failDevices = true;
    let failedCount = 0;
    let retryCount = 0;
    const responseCounts = new Map();
    let resolveInitialSettled;
    const initialSettled = new Promise((r) => { resolveInitialSettled = r; });
    page.on('response', (res) => {
      const p = new URL(res.url()).pathname;
      responseCounts.set(p, (responseCounts.get(p) || 0) + 1);
      if ((responseCounts.get('/api/devices') || 0) >= 1
        && (responseCounts.get('/api/speech/capabilities') || 0) >= 1
        && (responseCounts.get('/api/hosts') || 0) >= 2
        && (responseCounts.get('/api/sessions') || 0) >= 2) {
        resolveInitialSettled();
      }
    });
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/auth/me') return route.fulfill({ json: { authenticated: true, member: { memberId: 'owner', role: 'owner' } } });
      if (pathname === '/api/devices') {
        if (failDevices) {
          failedCount += 1;
          return route.fulfill({ status: 503, json: { error: 'transient' } });
        }
        retryCount += 1;
        return route.fulfill({ json: { devices: sampleDevices } });
      }
      if (pathname === '/api/speech/capabilities') return route.fulfill({ json: { ok: true, providers: {} } });
      if (pathname === '/api/projects') return route.fulfill({ json: { projects: [] } });
      if (pathname === '/api/hosts') return route.fulfill({ json: { hosts: [] } });
      if (pathname === '/api/sessions') return route.fulfill({ json: { sessions: [], favorites: { memberId: 'owner', revision: 0, items: [] } } });
      if (pathname === '/api/pubsub/negotiate') return route.fulfill({ json: { mode: 'polling' } });
      return route.fulfill({ json: {} });
    });

    await page.goto(site.url);
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await initialSettled;
    // Drain microtasks so refresh()'s Promise.all finally block clears inFlightRefresh under frozen clock
    await page.evaluate(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
    assert.equal(failedCount, 1, 'initial bootstrap /api/devices must have executed and received 503');
    assert.equal(retryCount, 0);
    assert.equal(await page.evaluate(() => window.DeviceControlUi.getDevices().length), 0);

    failDevices = false;
    const devicesToggle = page.locator('[data-sidebar-disclosure="devices"]');
    await devicesToggle.click();
    await page.locator('.sidebar-device-type-group[data-device-type="mobile_robot"] .sidebar-device-row[data-device-id="rover-dell-7400"]').waitFor({ state: 'visible' });
    assert.equal(retryCount, 1, 'expanding empty Devices after initial 503 must trigger exactly one retry');
  } finally {
    await retryCtx.close();
  }
  assert.deepEqual(site.unexpected, []);
});
