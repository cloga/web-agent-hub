import assert from 'node:assert/strict';

export async function verifyAzureUi(evaluate, viewport, snapshot) {
  const result = await evaluate(`(async () => {
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const uuid = '11111111-2222-3333-4444-555555555555';
    const root = document.getElementById('azure-auth-panel');
    let owner = true, status = 'pending', phase, bindings = {}, calls = [], operation, overrides, read, cancel, ttl = 600000;
    const editable = { sessionId: 'hub-session', title: 'Deployment session', azureProfileId: null, azureSubscriptionId: null };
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
      if (path === '/api/azure/hosts/dsh/sessions') return { sessions: [{ ...editable }] };
      if (path === '/api/sessions/hub-session' && options.method === 'PATCH') {
        Object.assign(editable, JSON.parse(options.body));
        return { session: { ...editable } };
      }
      if (path.endsWith('/cancel')) return cancel ? cancel() : { operationId: uuid, cancelRequested: true };
      if (path.includes('/operations/')) {
        const reply = { ...operation, status, phase, verificationUri: 'https://microsoft.com/devicelogin', userCode: 'ABCD12345',
          ...(status === 'succeeded' ? { profile: { profileId: operation.profileId, status: 'authenticated', subscriptions: [], user: 'new@example.com' } } : {}),
          ...overrides };
        return read ? read(reply) : reply;
      }
      operation = { operationId: uuid, expiresAt: new Date(Date.now() + ttl).toISOString(),
        hostId: path.split('/')[4], profileId: JSON.parse(options.body).profileId };
      return operation;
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
    const hidden = (reason) => {
      const href = panel.link.hasAttribute('href');
      const visible = panel.link.getClientRects().length > 0;
      check(!href && !visible, reason + ': href=' + href + ', visible=' + visible);
      check(!panel.code.textContent && !panel.code.getClientRects().length && !panel.copy.getClientRects().length
        && !panel.loginSteps.getClientRects().length, reason + ': all sign-in steps must be hidden');
      panel.dialog.querySelector('button').focus();
      panel.copy.focus();
      panel.link.focus();
      check(![panel.copy, panel.link].includes(document.activeElement), reason + ': hidden controls must not take focus');
    };
    const posts = () => calls.filter(({ body }) => body).length;
    hosts[0].displayName = hosts[1].displayName = 'Synthetic shared display name';
    await panel.load();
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
      hidden('pending login');
      check(panel.status.textContent.includes('等待操作状态'), 'legacy pending remains neutral');
      phase = 'awaiting_host';
      await panel.poll();
      check(panel.status.textContent.includes('等待宿主机领取'), 'unclaimed status shown');
      phase = 'host_claimed';
      await panel.poll();
      check(panel.status.textContent.includes('已领取') && panel.status.textContent.includes('等待设备代码'), 'claimed status shown');
      check([host.displayName + ' (' + host.hostId + ')', 'team-2', '登录', '操作期限', '已等待']
        .every((value) => panel.target.textContent.includes(value)), 'duplicate display names are disambiguated and action timing shown');
      status = 'code_ready';
      phase = undefined;
      for (const update of [{ userCode: '------' }, { verificationUri: 'https://microsoft.com/devicelogin?code=ABCD12345' },
        { verificationUri: 'https://example.test/devicelogin' }, { operationId: 'other' }, { hostId: 'other' }, { profileId: 'other' },
        { status: 'unexpected' }, { status: ['code_ready'] }]) {
        overrides = update;
        await panel.poll();
        hidden('malformed or mismatched status');
        check(panel.status.textContent.includes('将重试查询'), 'invalid status explains retry');
      }
      overrides = undefined;
      await panel.poll();
      check(panel.code.textContent === 'ABCD12345' && panel.link.href === 'https://microsoft.com/devicelogin', 'code and safe link');
      let copied;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { copied = value; } } });
      panel.copy.click();
      await Promise.resolve();
      check(copied === 'ABCD12345', 'one-click code copy');
      check(panel.dialog.scrollWidth <= panel.dialog.clientWidth + 1, 'device dialog has no horizontal overflow');
      const before = posts();
      panel.dialog.close();
      panel.openLogin(host.hostId, 'other');
      await panel.begin(host.hostId === 'dsh' ? 'copilot-cli' : 'dsh', 'team-2', 'login');
      check(!panel.dialog.open && posts() === before && panel.error.textContent.includes('未发起新操作'), 'other host/profile not silently reused or posted');
      panel.resumeButton.click();
      await Promise.resolve();
      check(panel.dialog.open && panel.active.hostId === host.hostId && panel.active.profileId === 'team-2' && posts() === before,
        'resume recovers original target without a new POST');
      read = () => { throw new Error('simulated disconnect'); };
      await panel.poll();
      hidden('transient disconnect');
      check(panel.timer !== null && panel.status.textContent.includes('将重试查询'), 'disconnect schedules retry');
      for (const errorStatus of [401, 403, 404]) {
        read = () => { throw Object.assign(new Error('simulated HTTP error'), { status: errorStatus }); };
        await panel.poll();
        hidden('HTTP ' + errorStatus);
        check(panel.timer === null && !panel.retryButton.hidden && !panel.status.textContent.includes('将重试'), 'HTTP error stops automatic polling');
      }
      read = undefined;
      await panel.poll();
      check(panel.link.hasAttribute('href') && posts() === before, 'query recovery does not submit login again');
      let finishRead, finishCancel;
      read = (reply) => new Promise((resolve) => { finishRead = () => resolve(reply); });
      cancel = () => new Promise((_, reject) => { finishCancel = () => reject(new Error('cancel_dispatch_failed')); });
      const stale = panel.poll();
      const cancelling = panel.cancel();
      await panel.cancel();
      hidden('cancel clears immediately');
      check(posts() === before + 1, 'concurrent cancellation is deduplicated');
      finishRead();
      await stale;
      hidden('late ready response');
      read = undefined;
      finishCancel();
      await cancelling;
      check(!panel.cancelButton.disabled && panel.status.textContent.includes('可重试取消'), 'dispatch failure allows retry');
      hidden('failed cancellation still withholds code');
      cancel = undefined;
      phase = 'cancelling';
      status = 'pending';
      await panel.cancel();
      check(!panel.active.terminal && panel.cancelButton.disabled && panel.status.textContent.includes('等待宿主确认'), 'acceptance is not cancellation');
      hidden('server cancellation pending');
      const accepted = posts();
      await panel.cancel();
      check(posts() === accepted, 'accepted cancellation cannot be immediately repeated');
      const now = Date.now;
      Date.now = () => now() + 6000;
      try {
        await panel.poll();
        check(!panel.cancelButton.disabled && panel.status.textContent.includes('可重试取消'), 'persistent server cancellation permits a bounded retry');
        await panel.cancel();
        check(posts() === accepted + 1 && panel.cancelButton.disabled, 'retry redispatches once and resets cooldown');
        hidden('retry still withholds code');
      } finally { Date.now = now; }
      phase = undefined;
      status = 'cancelled';
      await panel.poll();
      check(panel.active.terminal && panel.timer === null, 'server cancellation stops polling');
      panel.dialog.close();
      status = 'pending';
    }
    phase = 'host_claimed';
    await panel.begin('dsh', 'default', 'refresh');
    hidden('non-login action');
    check(panel.status.textContent.includes('等待操作结果') && !panel.status.textContent.includes('设备代码'), 'non-login waiting does not describe sign-in');
    phase = undefined;
    status = 'code_ready';
    await panel.poll();
    hidden('non-login ready payload');
    status = 'cancelled';
    let lateReceipt;
    cancel = () => new Promise((resolve) => { lateReceipt = resolve; });
    const lateCancel = panel.cancel();
    await panel.poll();
    lateReceipt({ operationId: uuid, cancelRequested: true });
    await lateCancel;
    check(panel.status.textContent === '已取消' && panel.timer === null, 'late cancel receipt cannot replace terminal status');
    cancel = undefined;
    panel.dialog.close();
    ttl = 350;
    status = 'code_ready';
    await panel.begin('dsh', 'team', 'login');
    check(panel.link.hasAttribute('href'), 'ready before expiry');
    let lateStatus;
    read = (reply) => new Promise((resolve) => { lateStatus = () => resolve(reply); });
    const pastDeadline = panel.poll();
    await new Promise((resolve) => setTimeout(resolve, 400));
    hidden('deadline clears code even with an in-flight query');
    lateStatus();
    await pastDeadline;
    check(panel.timer === null && !panel.retryButton.hidden && !panel.forgetButton.hidden, 'expired unknown state stops and provides recovery');
    read = undefined;
    status = 'timed_out';
    await panel.poll();
    check(panel.active.terminal && panel.status.textContent.includes('操作超时'), 'server timeout remains authoritative');
    ttl = 600000;
    panel.dialog.close();
    status = 'pending';
    phase = 'cancelling';
    await panel.begin('copilot-cli', 'team', 'login');
    hidden('server cancellation without a local cancel request');
    check(panel.cancelButton.disabled && !panel.active.terminal && panel.status.textContent.includes('等待宿主确认'),
      'server cancellation is recognized without a local receipt');
    phase = undefined;
    status = 'cancelled';
    await panel.poll();
    panel.dialog.close();
    panel.repo.value = 'Owner/*';
    panel.bindingProfile.value = 'team';
    panel.bindingSubscription.value = uuid;
    panel.bindingForm.requestSubmit();
    await Promise.resolve();
    check(bindings['owner/*']?.profileId === 'team', 'wildcard pattern can be saved through the form');
    root.querySelector('.azure-binding button').click();
    check(panel.repo.value === 'owner/*' && panel.bindingProfile.value === 'team'
      && panel.bindingSubscription.value === uuid, 'wildcard binding editable');
    await panel.saveBindings({});
    check(!root.querySelector('.azure-binding'), 'binding deletion');
    await panel.openSessionProfiles(hosts[0]);
    check(panel.sessionDialog.open && panel.sessionSelect.value === editable.sessionId && !panel.sessionProfile.value,
      'host picker lists editable sessions and defaults to repository routing');
    check(panel.sessionDialog.scrollWidth <= panel.sessionDialog.clientWidth + 1, 'profile picker has no horizontal overflow');
    const sessionForm = panel.sessionSave.form;
    panel.sessionProfile.value = 'team';
    panel.sessionProfile.dispatchEvent(new Event('change'));
    panel.sessionSubscription.value = uuid;
    sessionForm.requestSubmit();
    await Promise.resolve();
    check(editable.azureProfileId === 'team' && editable.azureSubscriptionId === uuid, 'selection changes only the chosen session');
    panel.sessionProfile.value = '';
    panel.sessionProfile.dispatchEvent(new Event('change'));
    sessionForm.requestSubmit();
    await Promise.resolve();
    check(editable.azureProfileId === null && editable.azureSubscriptionId === null, 'clear restores repository routing');
    panel.sessionDialog.close();
    hosts[0].machineGroupId = hosts[1].machineGroupId = 'shared-machine';
    await panel.load();
    status = 'succeeded';
    await panel.begin('dsh', 'new-team', 'login');
    check(panel.hostList.textContent.includes('new@example.com') && !panel.code.textContent, 'successful login refreshes profiles before heartbeat propagation');
    hosts[1].azureAuth = { ...hosts[1].azureAuth, checkedAt: '2026-12-12T00:00:10Z',
      profiles: [...hosts[1].azureAuth.profiles, { profileId: 'new-team', user: 'sibling@example.com', status: 'authenticated' }] };
    const syncDeadline = Date.now() + 3000;
    while (!panel.hostList.textContent.includes('sibling@example.com') && Date.now() < syncDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    check(panel.hostList.textContent.includes('sibling@example.com'), 'open settings reflect the sibling heartbeat without a second login');
    status = 'pending';
    window.azureUiFixture = { panel, setOwner: (value) => { owner = value; }, calls, layout, hidden,
      setState: (value, hint) => { status = value; phase = hint; } };
    panel.openLogin('dsh', 'team');
    await panel.begin('dsh', 'team', 'login');
    clearTimeout(panel.timer);
    return { hosts: hosts.length, adapters: 2, calls: calls.length };
  })()`);
  assert.equal(result.adapters, 2);
  for (const theme of ['tech', 'business', 'playful']) {
    for (const status of ['pending', 'code_ready']) {
      const metrics = await evaluate(`(async () => {
        document.documentElement.dataset.theme = '${theme}';
        const { panel, layout, hidden, setState } = azureUiFixture;
        const status = '${status}';
        setState(status, status === 'pending' ? 'host_claimed' : undefined);
        await panel.poll();
        clearTimeout(panel.timer);
        if (status === 'pending') hidden('themed pending');
        else if (!panel.link.hasAttribute('href') || !panel.link.getClientRects().length) throw new Error('Ready link must be visible');
        const box = panel.dialog.getBoundingClientRect();
        return { noOverflow: layout() && panel.dialog.scrollWidth <= panel.dialog.clientWidth + 1,
          fits: box.left >= 0 && box.right <= innerWidth,
          font: parseFloat(getComputedStyle(panel.profile).fontSize),
          targets: [...panel.dialog.querySelectorAll('button, a')].filter((el) => el.getClientRects().length > 0)
            .every((el) => el.getBoundingClientRect().height >= 36
              && parseFloat(getComputedStyle(el).borderTopWidth) >= 1
              && getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)') };
      })()`);
      assert.ok(metrics.noOverflow && metrics.fits && metrics.targets, `${theme}/${viewport}/${status}: ${JSON.stringify(metrics)}`);
      if (viewport <= 768) assert.ok(metrics.font >= 16, 'No mobile input zoom');
      await snapshot?.(`azure-${status}-${theme}-${viewport}`);
    }
  }
  await evaluate(`(async () => {
    const { panel, setOwner, calls } = azureUiFixture;
    const before = calls.length;
    setOwner(false);
    await panel.load();
    if (!panel.root.classList.contains('hidden') || panel.dialog.open || panel.code.textContent || panel.target.textContent
      || panel.notice.textContent || panel.options.childElementCount || calls.length !== before) {
      throw new Error('Owner revocation must erase metadata, stop polling and prevent API calls');
    }
    panel.dialog.remove();
    panel.sessionDialog.remove();
    panel.root.textContent = '';
    document.getElementById('admin-modal').classList.add('hidden');
    document.documentElement.dataset.theme = 'business';
    delete window.azureUiFixture;
  })()`);
  console.log(`[verify-web-mobile] Azure ${viewport}px: 3 themes, both adapters, offline/default guards, polling, wildcards, session overrides and sibling convergence verified.`);
}
