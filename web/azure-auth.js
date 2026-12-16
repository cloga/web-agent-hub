(function () {
  'use strict';
  const PROFILE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  const REPO = /^[a-z0-9](?:[a-z0-9-]{0,38})\/(?:[a-z0-9._-]{1,100}|\*)$/;
  const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
  const STATUS = { pending: '等待操作状态…', code_ready: '请打开 Microsoft 登录页并输入设备代码',
    succeeded: '操作成功', failed: '操作失败', cancelled: '已取消', timed_out: '操作超时' };
  const ACTION = { login: '登录', refresh: '刷新探测', logout: '登出', 'set-subscription': '切换订阅' };
  const CANCEL_RETRY_MS = 5000;
  const localTime = (value) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '等待探测';
  function node(tag, text = '', className = '') {
    const el = document.createElement(tag);
    el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  function button(text, handler) {
    const el = node('button', text, 'auth-button');
    el.type = 'button';
    el.addEventListener('click', handler);
    return el;
  }
  function badge(text, positive) {
    const el = node('span', text, 'auth-status');
    if (positive) el.dataset.state = 'positive';
    return el;
  }
  function field(form, title, { maxLength = 36, required = false, pattern = '' } = {}) {
    const label = node('label', title), input = node('input', '', 'text-input');
    input.maxLength = maxLength;
    input.required = required;
    input.autocomplete = 'off';
    input.spellcheck = false;
    if (pattern) input.pattern = pattern;
    label.append(input);
    form.append(label);
    return input;
  }
  function deviceUri(raw) {
    try {
      const url = new URL(raw);
      return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash
        && ((['microsoft.com', 'www.microsoft.com', 'aka.ms'].includes(url.hostname) && url.pathname === '/devicelogin')
          || (url.hostname === 'login.microsoftonline.com' && url.pathname === '/common/oauth2/deviceauth')) ? url.href : '';
    } catch { return ''; }
  }
  class AzureAuthPanel {
    constructor({ root, api, isOwner, hostTooltip }) {
      this.root = root;
      this.api = api;
      this.isOwner = isOwner;
      this.hostTooltip = hostTooltip;
      this.generation = 0;
      this.bindings = {};
      this.hosts = [];
      this.active = null;
      this.timer = null;
      this.error = node('p', '', 'settings-hint');
      this.error.setAttribute('role', 'status');
      this.error.setAttribute('aria-live', 'polite');
      this.hostList = node('div');
      this.bindingList = node('div');
      const heading = node('div', '', 'section-row');
      this.resumeButton = button('查看本页 Azure 操作', () => this.resume());
      this.resumeButton.hidden = true;
      heading.append(node('h4', 'Azure CLI 多账号'), button('刷新视图', () => this.load()), this.resumeButton);
      this.root.append(heading, node('p', '仅 Owner 可见；凭据留在宿主。原生 default 只读，远程登录使用命名隔离档位。Azure CLI 可用不代表已登录。', 'settings-hint'),
        this.error, this.hostList, node('h4', '仓库 → Azure 档位'), this.bindingList);
      this.buildBindingForm();
      this.buildDialog();
      this.buildSessionDialog();
    }
    buildBindingForm() {
      const form = node('form', '', 'azure-form auth-binding-form');
      this.repo = field(form, '仓库 owner/repo 或 owner/*', { maxLength: 140, required: true });
      this.bindingProfile = field(form, '档位 ID', { maxLength: 32, required: true, pattern: PROFILE.source });
      this.bindingSubscription = field(form, '订阅 UUID（可选）', { pattern: UUID.source });
      this.bindingTenant = field(form, '租户 UUID（可选）', { pattern: UUID.source });
      this.bindingLabel = field(form, '备注（可选）', { maxLength: 60 });
      const actions = node('div', '', 'azure-actions');
      const save = node('button', '保存映射', 'auth-button');
      save.type = 'submit';
      actions.append(save, button('新建 / 清空', () => { form.reset(); this.editingRepo = ''; }));
      form.append(actions);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const repo = this.repo.value.trim().toLowerCase(), profileId = this.bindingProfile.value.trim();
        const repoName = repo.split('/')[1];
        if (!REPO.test(repo) || ['.', '..'].includes(repoName) || repoName.endsWith('.git') || !PROFILE.test(profileId)) {
          this.error.textContent = '请填写有效 owner/repo 或 owner/* 与小写档位 ID。';
          return;
        }
        const binding = { profileId };
        for (const [key, input] of [['subscriptionId', this.bindingSubscription], ['tenantId', this.bindingTenant], ['label', this.bindingLabel]]) {
          if (input.value.trim()) binding[key] = input.value.trim();
        }
        const next = { ...this.bindings };
        if (this.editingRepo) delete next[this.editingRepo];
        next[repo] = binding;
        save.disabled = true;
        if (await this.saveBindings(next)) { form.reset(); this.editingRepo = ''; }
        save.disabled = false;
      });
      this.bindingForm = form;
      this.root.append(form);
    }
    buildSessionDialog() {
      const dialog = this.sessionDialog = node('dialog', '', 'azure-auth-dialog');
      dialog.setAttribute('aria-label', '会话 Azure 档位');
      const head = node('div', '', 'section-row');
      head.append(node('h3', '会话 Azure 档位'), button('关闭', () => dialog.close()));
      const form = node('form', '', 'azure-form');
      const controls = node('div', '', 'azure-actions');
      const session = this.sessionSelect = node('select', '', 'host-select');
      session.setAttribute('aria-label', '会话');
      const profile = this.sessionProfile = node('select', '', 'host-select');
      profile.setAttribute('aria-label', 'Azure 档位');
      controls.append(session, profile);
      form.append(controls);
      const subscription = this.sessionSubscription = field(form, '本会话订阅 UUID（可选）');
      const save = this.sessionSave = node('button', '保存会话档位', 'btn-primary');
      save.type = 'submit';
      const status = this.sessionStatus = node('p', '', 'settings-hint');
      status.setAttribute('role', 'status');
      form.append(save, status);
      dialog.append(head, node('p', '只影响此会话后续派发；不更改档位的默认订阅。', 'settings-hint'), form);
      document.body.append(dialog);
      session.addEventListener('change', () => this.renderSessionProfile());
      profile.addEventListener('change', () => {
        subscription.value = '';
        subscription.disabled = !profile.value;
      });
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const picker = this.sessionPicker;
        const selected = picker?.sessions.find((item) => item.sessionId === session.value);
        const subscriptionId = subscription.value.trim();
        if (!selected || save.disabled || !this.isOwner()) return;
        if (subscriptionId && (!profile.value || !UUID.test(subscriptionId))) {
          status.textContent = '请输入有效的订阅 UUID。';
          return;
        }
        save.disabled = session.disabled = profile.disabled = subscription.disabled = true;
        try {
          const result = await this.api(`/api/sessions/${encodeURIComponent(selected.sessionId)}`, {
            method: 'PATCH', timeoutMs: 12000,
            body: JSON.stringify({ azureProfileId: profile.value || null, azureSubscriptionId: subscriptionId || null }),
          });
          if (this.sessionPicker !== picker || !this.isOwner()) return;
          if (result?.session?.sessionId !== selected.sessionId) throw new Error('会话响应不匹配。');
          selected.azureProfileId = result.session.azureProfileId;
          selected.azureSubscriptionId = result.session.azureSubscriptionId;
          this.renderSessionProfile();
          status.textContent = '已保存；仅用于后续派发。';
        } catch (error) {
          if (this.sessionPicker === picker) status.textContent = error.message;
        } finally {
          if (this.sessionPicker === picker) {
            save.disabled = session.disabled = profile.disabled = false;
            subscription.disabled = !profile.value;
          }
        }
      });
      dialog.addEventListener('close', () => { if (!dialog.open) this.sessionPicker = null; });
    }
    async openSessionProfiles(host) {
      if (!this.isOwner()) return;
      const picker = this.sessionPicker = { host, sessions: [] };
      this.sessionSelect.replaceChildren();
      this.renderSessionProfile();
      this.sessionStatus.textContent = '正在读取会话…';
      if (!this.sessionDialog.open) this.sessionDialog.showModal();
      try {
        const { sessions } = await this.api(`/api/azure/hosts/${encodeURIComponent(host.hostId)}/sessions`, {
          cache: 'no-store', timeoutMs: 12000,
        });
        if (this.sessionPicker !== picker || !this.isOwner()) return;
        picker.sessions = sessions;
        for (const { sessionId, title } of sessions) {
          const option = node('option', title || sessionId);
          option.value = sessionId;
          this.sessionSelect.append(option);
        }
        this.renderSessionProfile();
        this.sessionStatus.textContent = sessions.length ? '' : '暂无可编辑会话。';
      } catch (error) {
        if (this.sessionPicker === picker) this.sessionStatus.textContent = error.message;
      }
    }
    renderSessionProfile() {
      const { host, sessions } = this.sessionPicker || {};
      const selected = sessions?.find((item) => item.sessionId === this.sessionSelect.value);
      const inherit = node('option', '按仓库绑定');
      inherit.value = '';
      this.sessionProfile.replaceChildren(inherit);
      const profiles = new Set(['default', ...(host?.azureAuth?.profiles || []).map((item) => item.profileId), selected?.azureProfileId]);
      for (const id of profiles) {
        if (!PROFILE.test(id || '')) continue;
        const option = node('option', id === 'default' ? 'default（原生，只读）' : id);
        option.value = id;
        this.sessionProfile.append(option);
      }
      this.sessionProfile.value = selected?.azureProfileId || '';
      this.sessionSubscription.value = selected?.azureSubscriptionId || '';
      this.sessionSelect.disabled = this.sessionProfile.disabled = this.sessionSave.disabled = !selected;
      this.sessionSubscription.disabled = !this.sessionProfile.value;
    }
    buildDialog() {
      this.dialog = node('dialog', '', 'azure-auth-dialog');
      this.dialog.setAttribute('aria-label', 'Azure 远程认证');
      const heading = node('div', '', 'section-row');
      heading.append(node('h3', 'Azure 远程认证'), button('关闭', () => this.dialog.close()));
      this.form = node('form', '', 'azure-form');
      this.fields = node('fieldset', '', 'azure-form');
      this.profile = field(this.fields, '选择或新建命名档位', { maxLength: 32, required: true, pattern: PROFILE.source });
      this.profile.setAttribute('list', 'azure-profile-options');
      this.options = node('datalist');
      this.options.id = 'azure-profile-options';
      this.profile.addEventListener('input', () => {
        this.profile.setCustomValidity(PROFILE.test(this.profile.value) && this.profile.value !== 'default'
          ? '' : '使用 1–32 位小写字母、数字、_、-；首位为字母或数字；default 只读。');
      });
      this.tenant = field(this.fields, '租户 UUID（可选）', { pattern: UUID.source });
      this.submit = node('button', '获取 Device Code', 'btn-primary');
      this.submit.type = 'submit';
      this.fields.append(this.options, this.submit);
      this.form.append(this.fields);
      this.form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!PROFILE.test(this.profile.value) || this.profile.value === 'default') return;
        this.begin(this.hostId, this.profile.value, 'login', this.tenant.value ? { tenantId: this.tenant.value } : {});
      });
      this.status = node('p', '', 'settings-hint');
      this.status.setAttribute('role', 'status');
      this.status.setAttribute('aria-live', 'polite');
      this.target = node('p', '', 'settings-hint');
      this.notice = node('p', '', 'settings-hint');
      this.loginSteps = node('div');
      this.link = node('a', '打开 Microsoft 登录页 ↗', 'auth-button');
      this.link.target = '_blank';
      this.link.rel = 'noopener noreferrer';
      this.link.addEventListener('click', (event) => {
        if (!this.canUseCode()) { event.preventDefault(); this.clearCode(); }
      });
      this.code = node('code', '', 'azure-device-code');
      this.copy = button('复制设备代码', async () => {
        if (!this.canUseCode()) { this.clearCode(); return; }
        const active = this.active, code = this.code.textContent;
        let message = '代码已复制，请仅输入到 Microsoft 登录页面。';
        try { await navigator.clipboard.writeText(code); }
        catch { message = '复制失败，请手动选择代码。'; }
        if (this.active === active && this.canUseCode() && this.code.textContent === code) this.status.textContent = message;
      });
      this.cancelButton = button('取消当前操作', () => this.cancel());
      this.retryButton = button('重新查询状态', () => this.poll());
      this.forgetButton = button('停止跟踪此操作', () => {
        if (!this.active?.paused || Date.now() < this.active.deadline) return;
        this.active = null;
        this.resumeButton.hidden = true;
        this.dialog.close();
      });
      this.retryButton.hidden = this.forgetButton.hidden = true;
      const actions = node('div', '', 'azure-actions');
      actions.append(this.code, this.copy, this.link);
      this.loginSteps.append(actions, node('p', '请本人完成 Microsoft 登录与 MFA，仅在 Microsoft 登录页输入设备代码。', 'settings-hint'));
      const operationActions = node('div', '', 'azure-actions');
      operationActions.append(this.cancelButton, this.retryButton, this.forgetButton);
      this.dialog.append(heading, this.target, this.form, this.status, this.loginSteps, this.notice, operationActions);
      this.dialog.addEventListener('close', () => { if (!this.dialog.open) this.clearCode(); });
      document.body.append(this.dialog);
      this.clearCode();
    }
    async load({ hostsOnly = false } = {}) {
      if (!this.isOwner()) { this.destroy(); return; }
      const generation = this.generation, sequence = this.loadSequence = (this.loadSequence || 0) + 1;
      this.root.classList.remove('hidden');
      try {
        const data = await this.api('/api/azure/config', { cache: 'no-store', timeoutMs: 12000 });
        if (generation !== this.generation || sequence !== this.loadSequence || !this.isOwner()) return;
        this.hosts = data.hosts || [];
        this.renderHosts();
        if (!hostsOnly) {
          this.bindings = data.bindings || {};
          this.renderBindings();
          this.error.textContent = '';
        }
      } catch (error) { if (generation === this.generation) this.error.textContent = error.message; }
    }
    renderHosts() {
      this.hostList.textContent = '';
      if (!this.hosts.length) this.hostList.append(node('p', '暂无宿主机。', 'settings-hint'));
      for (const host of this.hosts) {
        const card = node('section', '', 'azure-host'), auth = host.azureAuth;
        const head = node('header', '', 'auth-host-head');
        const title = node('h5', host.displayName || host.hostId);
        head.title = title.title = this.hostTooltip(host);
        head.append(title, badge(host.online ? '在线' : '离线', host.online),
          node('p', auth ? `Azure CLI ${auth.cliAvailable ? '可用' : '未检测到'} · 探测：${localTime(auth.checkedAt)}`
            : '尚无 Azure 状态，请更新宿主适配器。', 'settings-hint'));
        card.append(head);
        const actions = node('div', '', 'azure-actions');
        const login = button('登录新档位', () => this.openLogin(host.hostId, 'personal'));
        const refresh = button('刷新探测', () => this.begin(host.hostId, 'default', 'refresh'));
        const sessionProfiles = button('会话档位', () => this.openSessionProfiles(host));
        login.disabled = refresh.disabled = sessionProfiles.disabled = !host.online;
        actions.append(login, refresh, sessionProfiles);
        card.append(actions);
        for (const profile of auth?.profiles || []) {
          const item = node('div', '', 'azure-profile'), controls = node('div', '', 'azure-actions');
          const info = node('div', '', 'auth-profile-info'), title = node('div', '', 'auth-item-title');
          const status = { authenticated: '已登录', auth_required: '未登录', error: '探测失败' }[profile.status] || profile.status;
          title.append(node('strong', profile.profileId), badge(status, profile.status === 'authenticated'));
          info.append(title);
          const details = [profile.user, profile.tenantId, profile.subscriptionName, profile.subscriptionId, profile.error].filter(Boolean);
          if (details.length) info.append(node('p', details.join(' · '), 'settings-hint'));
          item.append(info);
          const refreshProfile = button('刷新', () => this.begin(host.hostId, profile.profileId, 'refresh'));
          refreshProfile.disabled = !host.online;
          controls.append(refreshProfile);
          if (profile.profileId !== 'default') {
            const signIn = button('登录', () => this.openLogin(host.hostId, profile.profileId));
            const logout = button('登出', () => {
              if (window.confirm(`确认登出隔离档位 ${profile.profileId}？`)) this.begin(host.hostId, profile.profileId, 'logout');
            });
            signIn.disabled = logout.disabled = !host.online;
            controls.append(signIn, logout);
            if (profile.subscriptions?.length) {
              const select = node('select', '', 'host-select');
              select.setAttribute('aria-label', `${profile.profileId} 默认订阅`);
              for (const sub of profile.subscriptions) {
                const option = node('option', sub.name || sub.id);
                option.value = sub.id;
                option.selected = sub.id === profile.subscriptionId;
                select.append(option);
              }
              const switchButton = button('切换订阅', () => this.begin(host.hostId, profile.profileId, 'set-subscription', { subscriptionId: select.value }));
              select.disabled = switchButton.disabled = !host.online;
              controls.append(select, switchButton);
            }
          }
          item.append(controls);
          card.append(item);
        }
        this.hostList.append(card);
      }
    }
    watchSiblingRefresh(hostId) {
      const group = this.hosts.find((host) => host.hostId === hostId)?.machineGroupId;
      if (!group) return;
      const previous = new Map(this.hosts.filter((host) => host.hostId !== hostId && host.online && host.machineGroupId === group)
        .map((host) => [host.hostId, host.azureAuth?.checkedAt]));
      if (!previous.size) return;
      clearTimeout(this.siblingTimer);
      const generation = this.generation;
      const deadline = Date.now() + 12000;
      const poll = async () => {
        if (generation !== this.generation || !this.isOwner() || !this.root.getClientRects().length) return;
        await this.load({ hostsOnly: true });
        if (generation === this.generation && Date.now() < deadline && this.hosts.some((host) => previous.has(host.hostId)
          && host.online && host.azureAuth?.checkedAt === previous.get(host.hostId))) {
          this.siblingTimer = setTimeout(poll, 1500);
        }
      };
      this.siblingTimer = setTimeout(poll, 1000);
    }
    renderBindings() {
      this.bindingList.textContent = '';
      for (const [repo, binding] of Object.entries(this.bindings)) {
        const row = node('div', '', 'azure-binding');
        row.append(node('span', `${repo} → ${binding.profileId}${binding.subscriptionId ? ` · ${binding.subscriptionId}` : ''}`),
          button('编辑', () => {
            this.editingRepo = repo;
            this.repo.value = repo;
            this.bindingProfile.value = binding.profileId;
            this.bindingSubscription.value = binding.subscriptionId || '';
            this.bindingTenant.value = binding.tenantId || '';
            this.bindingLabel.value = binding.label || '';
            this.repo.focus();
          }), button('移除', async () => {
            const next = { ...this.bindings };
            delete next[repo];
            await this.saveBindings(next);
          }));
        this.bindingList.append(row);
      }
    }
    async saveBindings(bindings) {
      if (!this.isOwner() || this.savingBindings) return false;
      this.savingBindings = true;
      const generation = this.generation;
      try {
        const data = await this.api('/api/azure/bindings', { method: 'PUT', body: JSON.stringify({ bindings }), timeoutMs: 12000 });
        if (generation !== this.generation || !this.isOwner()) return false;
        this.bindings = data.bindings;
        this.renderBindings();
        this.error.textContent = '映射已保存，新任务将使用新绑定。';
        return true;
      } catch (error) { if (generation === this.generation) this.error.textContent = error.message; return false; }
      finally { this.savingBindings = false; }
    }
    clearCode() {
      this.loginSteps.hidden = true;
      this.code.textContent = '';
      this.link.removeAttribute('href');
    }
    canUseCode() {
      const active = this.active;
      return this.isOwner() && this.dialog.open && !this.loginSteps.hidden && active?.action === 'login'
        && !active.terminal && !active.cancellation && Date.now() < active.deadline;
    }
    describe({ hostId, profileId, action, expiresAt, startedAt }) {
      const host = this.hosts.find((item) => item.hostId === hostId);
      const label = host?.displayName && host.displayName !== hostId ? `${host.displayName} (${hostId})` : hostId;
      this.target.textContent = [`宿主：${label}`, `档位：${profileId}`, `操作：${ACTION[action]}`,
        ...(expiresAt ? [`操作期限：${localTime(expiresAt)}（非设备码有效期）`] : []),
        ...(startedAt ? [`已等待 ${Math.floor(Math.max(0, Date.now() - startedAt) / 1000)} 秒`] : [])].join(' · ');
    }
    resume() {
      if (!this.active || !this.isOwner()) return;
      this.clearCode();
      if (!this.dialog.open) this.dialog.showModal();
      if (!this.active.paused) void this.poll();
    }
    hasOtherOperation(hostId, profileId, action) {
      const active = this.active;
      if (!active || active.terminal) return false;
      if (active.hostId === hostId && active.profileId === profileId && active.action === action) this.resume();
      else this.error.textContent = '未发起新操作。本页已有 Azure 操作，请通过「查看本页 Azure 操作」返回。';
      return true;
    }
    openLogin(hostId, profileId) {
      if (!this.isOwner() || this.hasOtherOperation(hostId, profileId, 'login')) return;
      this.active = null;
      this.resumeButton.hidden = true;
      this.hostId = hostId;
      this.profile.value = profileId;
      this.profile.setCustomValidity('');
      this.tenant.value = '';
      this.options.textContent = '';
      for (const profile of this.hosts.find((host) => host.hostId === hostId)?.azureAuth?.profiles || []) {
        if (profile.profileId === 'default') continue;
        const option = node('option'); option.value = profile.profileId; this.options.append(option);
      }
      this.fields.hidden = false;
      this.cancelButton.hidden = this.retryButton.hidden = this.forgetButton.hidden = true;
      this.describe({ hostId, profileId, action: 'login' });
      this.notice.textContent = '';
      this.status.textContent = '使用命名隔离档位，不修改原生 default。';
      this.clearCode();
      if (!this.dialog.open) this.dialog.showModal();
    }
    async begin(hostId, profileId, action, extra = {}) {
      if (!this.isOwner() || this.hasOtherOperation(hostId, profileId, action)) return;
      const active = this.active = { hostId, profileId, action, startedAt: Date.now() };
      this.clearCode();
      this.fields.hidden = true;
      this.cancelButton.hidden = this.retryButton.hidden = this.forgetButton.hidden = true;
      this.resumeButton.hidden = false;
      this.error.textContent = '';
      this.describe(active);
      this.notice.textContent = '关闭不会取消。可从设置页的「查看本页 Azure 操作」返回。';
      this.status.textContent = '正在发送请求…';
      if (!this.dialog.open) this.dialog.showModal();
      let operation, startError;
      try {
        operation = await this.api(`/api/azure/hosts/${encodeURIComponent(hostId)}/${action === 'login' ? 'login/start' : 'action'}`, {
          method: 'POST', body: JSON.stringify({ profileId, ...(action === 'login' ? {} : { action }), ...extra }), timeoutMs: 12000,
        });
      } catch (error) {
        startError = error;
        operation = error.data;
      }
      if (!this.isCurrent(active)) return;
      const deadline = typeof operation?.expiresAt === 'string' ? Date.parse(operation.expiresAt) : NaN;
      if (typeof operation?.operationId !== 'string' || !UUID.test(operation.operationId) || !Number.isFinite(deadline)) {
        active.terminal = true;
        this.notice.textContent = '';
        this.status.textContent = `未取得操作回执（${startError?.message || '响应无效'}）。请关闭并刷新视图核实；未自动重发。`;
        return;
      }
      Object.assign(active, { operationId: operation.operationId, expiresAt: operation.expiresAt, deadline });
      this.deadlineTimer = setTimeout(() => {
        if (!this.isCurrent(active) || active.terminal) return;
        this.clearCode();
        this.cancelButton.disabled = true;
        if (active.paused) {
          this.forgetButton.hidden = false;
          this.status.textContent = '已到本次操作期限，状态未确认；自动查询已停止。';
        } else {
          this.status.textContent = '已到本次操作期限，正在核对最终状态…';
          void this.poll();
        }
      }, Math.max(0, deadline - Date.now()));
      this.cancelButton.hidden = false;
      await this.poll();
    }
    isCurrent(active) {
      return this.active === active && this.isOwner();
    }
    pause(active, message) {
      active.paused = true;
      this.retryButton.hidden = false;
      this.forgetButton.hidden = Date.now() < active.deadline;
      this.status.textContent = `${message}；自动查询已停止，可重新查询状态。`;
    }
    async poll() {
      const active = this.active;
      if (!active?.operationId || active.terminal || active.polling || !this.isOwner()) return;
      clearTimeout(this.timer);
      this.timer = null;
      if (active.paused) this.status.textContent = '正在重新查询状态…';
      active.paused = false;
      active.polling = true;
      this.retryButton.hidden = this.forgetButton.hidden = true;
      const cancellation = active.cancellation;
      try {
        const state = await this.api(`/api/azure/operations/${encodeURIComponent(active.operationId)}`, { cache: 'no-store', timeoutMs: 12000 });
        if (!this.isCurrent(active)) return;
        if (state?.operationId !== active.operationId || state.hostId !== active.hostId || state.profileId !== active.profileId
          || typeof state.expiresAt !== 'string' || Date.parse(state.expiresAt) !== active.deadline
          || typeof state.status !== 'string' || !Object.hasOwn(STATUS, state.status)) {
          throw new Error('状态响应无效或与本次操作不匹配');
        }
        // A nonterminal read begun before cancellation cannot describe its progress.
        if (cancellation !== active.cancellation && !TERMINAL.has(state.status)) return;
        this.describe(active);
        active.terminal = TERMINAL.has(state.status);
        if (active.terminal) {
          this.clearCode();
          clearTimeout(this.deadlineTimer);
          this.cancelButton.hidden = true;
          this.notice.textContent = '';
          this.status.textContent = [STATUS[state.status], state.error].filter(Boolean).join(' · ');
          if (state.status === 'succeeded' && active.action !== 'refresh') this.watchSiblingRefresh(active.hostId);
          await this.load();
          if (this.isCurrent(active) && state.status === 'succeeded' && state.profile?.profileId === active.profileId) {
            const host = this.hosts.find((item) => item.hostId === active.hostId);
            if (host) {
              host.azureAuth ||= { profiles: [] };
              host.azureAuth.profiles = [...host.azureAuth.profiles.filter((item) => item.profileId !== active.profileId), state.profile];
              this.renderHosts();
            }
          }
          return;
        }
        if (Date.now() >= active.deadline) {
          this.clearCode();
          this.cancelButton.disabled = true;
          this.pause(active, '已到本次操作期限，未取得服务端最终状态');
          return;
        }
        if (state.phase === 'cancelling' && !active.cancellation) this.acceptCancellation(active);
        this.cancelButton.disabled = false;
        this.cancelButton.textContent = '取消当前操作';
        if (active.cancellation) {
          this.clearCode();
          this.showCancellation(active);
          return;
        }
        if (state.status === 'code_ready') {
          const uri = typeof state.verificationUri === 'string' && deviceUri(state.verificationUri);
          if (active.action !== 'login') throw new Error('状态响应与本次操作不匹配');
          if (state.phase !== undefined || !uri || typeof state.userCode !== 'string' || !/^[A-Z0-9][A-Z0-9-]{5,19}$/.test(state.userCode)) {
            throw new Error('收到无效的设备代码或登录地址');
          }
          if (this.dialog.open) {
            this.code.textContent = state.userCode;
            this.link.href = uri;
            this.loginSteps.hidden = false;
          }
          this.status.textContent = STATUS.code_ready;
        } else {
          this.clearCode();
          this.status.textContent = state.phase === 'awaiting_host' ? '等待宿主机领取…'
            : state.phase === 'host_claimed' ? (active.action === 'login' ? '宿主机已领取，等待设备代码…' : '宿主机已领取，等待操作结果…')
              : STATUS.pending;
        }
      } catch (error) {
        if (!this.isCurrent(active) || active.terminal || cancellation !== active.cancellation) return;
        this.clearCode();
        const message = ({ 401: '会话已失效，请重新登录 Agent Hub', 403: '当前无权查询此操作',
          404: '找不到此操作或已无法访问目标宿主' })[error.status] || `无法查询状态：${error.message}`;
        if (Date.now() >= active.deadline || [401, 403, 404].includes(error.status)) {
          this.pause(active, Date.now() >= active.deadline ? `已到本次操作期限；${message}` : message);
        } else this.status.textContent = `${message}；将重试查询。`;
      } finally {
        active.polling = false;
        if (this.isCurrent(active) && !active.terminal && !active.paused) {
          this.timer = setTimeout(() => this.poll(), 2000);
        }
      }
    }
    acceptCancellation(active) {
      active.cancellation = 'accepted';
      active.cancelRetryAt = Date.now() + CANCEL_RETRY_MS;
    }
    canCancel(active) {
      return Date.now() < active.deadline && active.cancellation !== 'sending'
        && (active.cancellation !== 'accepted' || Date.now() >= active.cancelRetryAt);
    }
    showCancellation(active) {
      this.cancelButton.disabled = !this.canCancel(active);
      this.cancelButton.textContent = '重试取消';
      this.status.textContent = active.cancellation === 'sending' ? '正在发送取消请求…'
        : active.cancellation === 'failed' ? '未确认取消请求已送达，可重试取消；最终结果以服务端为准。'
          : `已请求取消，等待宿主确认…${this.cancelButton.disabled ? '' : ' 未确认时可重试取消。'}`;
    }
    async cancel() {
      const active = this.active;
      if (!active?.operationId || active.terminal || !this.isOwner() || !this.canCancel(active)) return;
      active.cancellation = 'sending';
      this.clearCode();
      this.cancelButton.disabled = true;
      this.showCancellation(active);
      try {
        const receipt = await this.api(`/api/azure/operations/${encodeURIComponent(active.operationId)}/cancel`, {
          method: 'POST', body: '{}', timeoutMs: 12000,
        });
        if (!this.isCurrent(active) || active.terminal) return;
        if (receipt?.operationId === active.operationId && receipt.cancelRequested === true) this.acceptCancellation(active);
        else active.cancellation = 'failed';
      } catch {
        if (!this.isCurrent(active) || active.terminal) return;
        active.cancellation = 'failed';
      }
      if (Date.now() < active.deadline) this.showCancellation(active);
      await this.poll();
    }
    destroy() {
      this.generation++;
      clearTimeout(this.timer);
      clearTimeout(this.deadlineTimer);
      clearTimeout(this.siblingTimer);
      this.active = null;
      this.resumeButton.hidden = true;
      this.bindings = {};
      this.hosts = [];
      this.clearCode();
      this.editingRepo = '';
      this.hostList.textContent = this.bindingList.textContent = this.status.textContent = this.error.textContent = '';
      this.target.textContent = this.notice.textContent = this.options.textContent = '';
      this.hostId = null;
      this.bindingForm.reset();
      this.form.reset();
      this.sessionPicker = null;
      this.sessionDialog.close();
      this.root.classList.add('hidden');
      this.dialog.close();
    }
  }
  window.AzureAuthPanel = AzureAuthPanel;
})();
