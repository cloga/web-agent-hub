import test from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from '../ux-probe/browser.mjs';
import { serveLocalSite, renderLocalState } from '../ux-probe/local-site.mjs';

test('Super Master inline reasoning picker: single source of truth, persistent + one-turn override, badge, and 360/390/1280 layout', async () => {
  const site = await serveLocalSite();
  let browser;
  try {
    browser = await launchBrowser();
    for (const width of [360, 390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        const runtimeErrors = [];
        page.on('pageerror', (err) => runtimeErrors.push(err.message));
        await page.addInitScript(() => {
          window.__unhandledRejections = [];
          window.addEventListener('unhandledrejection', (ev) => {
            window.__unhandledRejections.push(String(ev.reason?.stack || ev.reason || 'unknown'));
          });
        });

        let savedPolicy = {
          reasoningEffort: 'xhigh',
          localEditPolicy: 'orchestrate_only',
          delegationMode: 'strict',
          verificationMode: 'strict',
          actionRules: {},
          customGuards: [],
          capabilityPacks: [],
        };
        const policyPuts = [];
        const turnPosts = [];

        await page.route('**/api/toolkit-catalog', (route) => route.fulfill({ json: { toolkits: [] } }));
        await page.route('**/api/realtime/negotiate**', (route) => route.fulfill({
          status: 503,
          json: { error: 'disabled in ui test' },
        }));
        await page.route('**/api/super-master/**', async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.pathname.endsWith('/policy')) {
            if (req.method() === 'PUT') {
              const body = req.postDataJSON();
              policyPuts.push(body);
              savedPolicy = { ...savedPolicy, ...body };
            }
            await route.fulfill({ json: { ok: true, policy: savedPolicy, activeGuardCount: 0 } });
            return;
          }
          if (url.pathname.endsWith('/work-orders')) {
            await route.fulfill({ json: { ok: true, workOrders: [], offset: 0, total: 0, hasMore: false } });
            return;
          }
          await route.fulfill({ json: { ok: true, workOrders: [], items: [], policy: savedPolicy, tasks: [] } });
        });
        await page.route('**/api/sessions/sm-1/queue**', (route) => route.fulfill({
          json: { queued: [], active: [] },
        }));
        await page.route('**/api/sessions/sm-1/turns', async (route) => {
          const body = route.request().postDataJSON();
          turnPosts.push(body);
          await route.fulfill({
            status: 202,
            json: {
              turnId: 't_sm_1',
              message: { messageId: 'm_u_1', role: 'user', content: body.prompt, createdAt: new Date().toISOString() },
            },
          });
        });
        await page.route('**/api/sessions/sm-1/messages**', (route) => route.fulfill({
          json: {
            messages: [
              {
                messageId: 'm_a_1',
                role: 'assistant',
                content: '已为您核查完毕。',
                durationMs: 3200,
                createdAt: new Date().toISOString(),
                reasoningMeta: {
                  policyMode: 'adaptive',
                  selectedMode: 'adaptive',
                  classifiedTier: 'high',
                  requestedEffort: 'high',
                  effectiveEffort: 'high',
                  isOneTurnOverride: false,
                },
              },
            ],
            hasMore: false,
          },
        }));

        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');

        // 1. Verify #sm-behavior-reasoning-select is completely removed from #sm-policy-modal
        assert.equal(await page.locator('#sm-behavior-reasoning-select').count(), 0);

        // 2. Verify #sm-reasoning-picker is hidden on regular session
        assert.equal(await page.locator('#sm-reasoning-picker').evaluate((el) => el.classList.contains('hidden')), true);

        // 3. Add a Super Master session to uxFixture and click the sidebar .sm-entry-btn to select it
        const diag = await page.evaluate(() => {
          const { state, renderSessions } = window.uxFixture;
          state.member = { memberId: 'owner-1', displayName: 'Owner', role: 'owner' };
          state.hosts = [{
            hostId: 'host-1',
            displayName: 'Probe Copilot',
            adapterType: 'copilot-cli',
            online: true,
            workspaceTree: [],
            models: [{ id: 'gpt-5', name: 'GPT-5' }],
          }];
          state.sessions.unshift({
            sessionId: 'sm-1',
            hostId: 'host-1',
            memberId: 'owner-1',
            title: 'Super Master',
            kind: 'direct',
            isSuperMaster: true,
            agentType: 'copilot-cli',
            updatedAt: '2026-12-14T00:00:00Z',
          });
          renderSessions();
          const entryBtn = document.querySelector('.sm-entry-btn');
          if (!entryBtn) throw new Error('Missing .sm-entry-btn in sidebar');
          entryBtn.click();
          const picker = document.getElementById('sm-reasoning-picker');
          return {
            activeSessionId: state.activeSessionId,
            pickerClass: picker ? picker.className : null,
            composerClass: document.getElementById('composer-form')?.className || null,
            rejections: window.__unhandledRejections || [],
          };
        });
        assert.equal(diag.activeSessionId, 'sm-1', `${width}px: expected activeSessionId=sm-1, got ${JSON.stringify(diag)} errors=${JSON.stringify(runtimeErrors)}`);
        assert.equal(diag.pickerClass?.includes('hidden'), false, `${width}px: picker should not be hidden: ${JSON.stringify(diag)} errors=${JSON.stringify(runtimeErrors)}`);

        await page.locator('#sm-reasoning-picker:not(.hidden)').waitFor({ timeout: 8000 });

        // 4. Verify initial persisted xhigh is preserved and displayed
        await page.locator('#sm-reasoning-btn-label').filter({ hasText: '🔒 极高' }).waitFor({ timeout: 5000 });

        // 5. Verify picker is to the left of #model-select in .composer-tools-right with zero overflow
        const orderCheck = await page.evaluate(() => {
          const picker = document.getElementById('sm-reasoning-picker');
          const modelSel = document.getElementById('model-select');
          const pRect = picker.getBoundingClientRect();
          const mRect = modelSel.getBoundingClientRect();
          const toolsRight = document.querySelector('.composer-tools-right').getBoundingClientRect();
          return {
            leftOfModel: modelSel.classList.contains('hidden') || pRect.right <= mRect.left + 2,
            noOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
            insideComposer: pRect.left >= toolsRight.left - 1 && pRect.right <= toolsRight.right + 1,
          };
        });
        assert.equal(orderCheck.leftOfModel, true, `${width}px: picker must be left of #model-select`);
        assert.equal(orderCheck.noOverflow, true, `${width}px: zero horizontal overflow`);
        assert.equal(orderCheck.insideComposer, true, `${width}px: picker inside .composer-tools-right`);

        // 6. Verify assistant message effective effort badge is rendered
        await page.locator('.msg-reasoning-meta').filter({ hasText: '⚡ 高' }).waitFor({ timeout: 5000 });

        // 7. Persistent switch to adaptive calls PUT /api/super-master/policy and menu stays inside viewport
        await page.locator('#sm-reasoning-btn').click();
        await page.locator('#sm-reasoning-menu:not(.hidden)').waitFor();
        const menuOverflow = await page.evaluate(() => {
          const menu = document.getElementById('sm-reasoning-menu').getBoundingClientRect();
          return menu.left < 0 || menu.right > window.innerWidth + 1;
        });
        assert.equal(menuOverflow, false, `${width}px: reasoning menu must stay within viewport`);

        await page.locator('.composer-reasoning-option[data-effort="adaptive"]').click();
        await page.locator('#sm-reasoning-btn-label').filter({ hasText: '⚡ 动态' }).waitFor();
        assert.equal(policyPuts.at(-1)?.reasoningEffort, 'adaptive');

        // 8. One-turn override: toggle "仅本轮覆写" -> pick low -> submit turn -> sends reasoningEffort='low' & auto-resets!
        await page.locator('#sm-reasoning-btn').click();
        await page.locator('#sm-reasoning-once-toggle').check();
        await page.locator('.composer-reasoning-option[data-effort="low"]').click();
        await page.locator('#sm-reasoning-btn-label').filter({ hasText: '🔒 低 · 本轮' }).waitFor();

        await page.locator('#prompt-input').fill('快速确认一下');
        await page.locator('#send-btn').click();
        await page.locator('#sm-reasoning-btn-label').filter({ hasText: /^⚡ 动态$/ }).waitFor({ timeout: 5000 });
        assert.equal(turnPosts.at(-1)?.reasoningEffort, 'low');

        assert.deepEqual(runtimeErrors, [], `${width}px: zero pageerror expected`);
      } finally {
        await context.close();
      }
    }
  } finally {
    if (browser) await browser.close();
    await site.close();
  }
});
