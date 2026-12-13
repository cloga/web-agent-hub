import assert from 'node:assert/strict';

export async function verifyAzureUi(evaluate, viewport, snapshot) {
  const result = await evaluate(`(async () => {
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const uuid = '11111111-2222-3333-4444-555555555555';
    const root = document.getElementById('azure-auth-panel');
    let owner = true, status = 'code_ready', bindings = {}, calls = [];
    const hosts = ['dsh', 'copilot-cli'].map((adapterType) => ({
      hostId: adapterType, displayName: adapterType, online: true,
      azureAuth: { cliAvailable: true, checkedAt: '2026-12-12T00:00:00Z', profiles: [
        { profileId: 'default', status: 'authenticated', user: 'native@example.com' },
        { profileId: 'team', status: 'authenticated', user: 'owner@example.com', tenantId: uuid,
          subscriptionId: uuid, subscriptionName: 'Very long subscription name repeated for mobile containment',
          subscriptions: [{ id: uuid, name: 'Very long subscription name repeated for mobile containment' }] },
      ] },
    }));
    hosts.push({ hostId: 'offline', displayName: '离线宿主', online: false });
    const panel = new AzureAuthPanel({ root, hostTooltip: layoutFixture.hostTooltip, isOwner: () => owner, api: async (path, options = {}) => {
      calls.push({ path, body: options.body && JSON.parse(options.body) });
      if (path === '/api/azure/config') return { hosts, bindings };
      if (path === '/api/azure/bindings') { bindings = JSON.parse(options.body).bindings; return { bindings }; }
      if (path.endsWith('/cancel')) { status = 'cancelled'; return {}; }
      if (path.includes('/operations/')) return { status, verificationUri: 'https://microsoft.com/devicelogin',
        userCode: 'ABCD12345', operationId: uuid,
        ...(status === 'succeeded' ? { profile: { profileId: 'new-team', status: 'authenticated', subscriptions: [], user: 'new@example.com' } } : {}) };
      return { operationId: uuid, expiresAt: new Date(Date.now() + 600000).toISOString() };
    } });
    document.getElementById('admin-modal').classList.remove('hidden');
    document.getElementById('tab-panel-agents').classList.remove('hidden');
    document.querySelectorAll('.tab-panel').forEach((el) => { if (el.id !== 'tab-panel-agents') el.classList.add('hidden'); });
    await panel.load();
    check(root.querySelectorAll('.azure-host').length === 3, 'both adapters and offline host render');
    const sameName = root.querySelector('.auth-host-head h5');
    const offline = root.querySelector('.azure-host:last-child .auth-host-head');
    check(sameName.title === 'dsh', 'same-name Azure host ID appears once');
    check(offline.title.includes('offline') && offline.querySelector('h5').title === offline.title
      && !offline.textContent.includes('offline'), 'distinct Azure host ID is tooltip-only');
    check([...root.querySelectorAll('.azure-host:last-child button')].every((el) => el.disabled), 'offline actions disabled');
    for (const profile of root.querySelectorAll('.azure-profile')) {
      if (profile.querySelector('strong').textContent.startsWith('default')) {
        check(profile.querySelectorAll('button').length === 1, 'default is read-only except refresh');
      }
    }
    const layout = () => [...root.querySelectorAll('.azure-host, .azure-actions, .azure-binding, select')]
      .filter((el) => el.getBoundingClientRect().width > 0)
      .every((el) => el.scrollWidth <= el.clientWidth + 1);
    check(layout(), 'Azure panel has no horizontal overflow');
    for (const host of hosts.slice(0, 2)) {
      panel.openLogin(host.hostId, 'team');
      panel.profile.value = '../escape';
      panel.profile.dispatchEvent(new Event('input'));
      check(!panel.profile.checkValidity(), 'traversal rejected live');
      panel.profile.value = 'default';
      panel.profile.dispatchEvent(new Event('input'));
      check(!panel.profile.checkValidity(), 'native default rejected live');
      panel.profile.value = 'team-2';
      panel.profile.dispatchEvent(new Event('input'));
      check(panel.profile.checkValidity(), 'named profile accepted');
      await panel.begin(host.hostId, 'team-2', 'login', { tenantId: uuid });
      check(panel.code.textContent === 'ABCD12345' && panel.link.href === 'https://microsoft.com/devicelogin', 'code and safe link');
      let copied;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { copied = value; } } });
      panel.copy.click();
      await Promise.resolve();
      check(copied === 'ABCD12345', 'one-click code copy');
      check(panel.dialog.scrollWidth <= panel.dialog.clientWidth + 1, 'device dialog has no horizontal overflow');
      await panel.cancel();
      await panel.poll();
      check(panel.active.terminal && !panel.code.textContent && !panel.link.hasAttribute('href'), 'cancel clears code');
      panel.dialog.close();
      status = 'code_ready';
    }
    panel.repo.value = 'owner/repo';
    panel.bindingProfile.value = 'team';
    await panel.saveBindings({ 'owner/repo': { profileId: 'team', subscriptionId: uuid } });
    root.querySelector('.azure-binding button').click();
    check(panel.bindingProfile.value === 'team' && panel.bindingSubscription.value === uuid, 'binding editable');
    await panel.saveBindings({});
    check(!root.querySelector('.azure-binding'), 'binding deletion');
    status = 'succeeded';
    await panel.begin('dsh', 'new-team', 'login');
    check(panel.hostList.textContent.includes('new@example.com') && !panel.code.textContent, 'successful login refreshes profiles before heartbeat propagation');
    status = 'code_ready';
    window.azureUiFixture = { panel, setOwner: (value) => { owner = value; }, calls, layout };
    panel.openLogin('dsh', 'team');
    await panel.begin('dsh', 'team', 'login');
    clearTimeout(panel.timer);
    return { hosts: hosts.length, adapters: 2, calls: calls.length };
  })()`);
  assert.equal(result.adapters, 2);
  for (const theme of ['tech', 'business', 'playful']) {
    const metrics = await evaluate(`(() => {
      document.documentElement.dataset.theme = '${theme}';
      const { panel, layout } = azureUiFixture;
      const box = panel.dialog.getBoundingClientRect();
      return { noOverflow: layout() && panel.dialog.scrollWidth <= panel.dialog.clientWidth + 1,
        overflow: [...panel.root.querySelectorAll('.azure-host, .azure-actions, .azure-binding, select'), panel.dialog]
          .filter((el) => el.getBoundingClientRect().width > 0 && el.scrollWidth > el.clientWidth + 1)
          .map((el) => ({ tag: el.tagName, className: el.className, scroll: el.scrollWidth, client: el.clientWidth })),
        fits: box.left >= 0 && box.right <= innerWidth,
        font: parseFloat(getComputedStyle(panel.profile).fontSize),
        targets: [...panel.dialog.querySelectorAll('button, a[href]')].filter((el) => el.getClientRects().length > 0)
          .every((el) => el.getBoundingClientRect().height >= 36
            && parseFloat(getComputedStyle(el).borderTopWidth) >= 1
            && getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)') };
    })()`);
    assert.ok(metrics.noOverflow && metrics.fits && metrics.targets, `${theme}/${viewport}: ${JSON.stringify(metrics)}`);
    if (viewport <= 768) assert.ok(metrics.font >= 16, 'No mobile input zoom');
    await snapshot?.(`azure-${theme}-${viewport}`);
  }
  await evaluate(`(async () => {
    const { panel, setOwner, calls } = azureUiFixture;
    const before = calls.length;
    setOwner(false);
    await panel.load();
    if (!panel.root.classList.contains('hidden') || panel.dialog.open || panel.code.textContent || calls.length !== before) {
      throw new Error('Owner revocation must erase metadata, stop polling and prevent API calls');
    }
    panel.dialog.remove();
    panel.root.textContent = '';
    document.getElementById('admin-modal').classList.add('hidden');
    document.documentElement.dataset.theme = 'business';
    delete window.azureUiFixture;
  })()`);
  console.log(`[verify-web-mobile] Azure ${viewport}px: 3 themes, both adapters, offline/default guards, live profile validation, code/cancel and binding CRUD verified.`);
}
