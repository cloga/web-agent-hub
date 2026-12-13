(function () {
  'use strict';
  const PROFILE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
  const STATUS = { pending: '等待宿主机响应…', code_ready: '请打开 Microsoft 登录页并输入设备代码',
    succeeded: '操作成功', failed: '操作失败', cancelled: '已取消', timed_out: '操作超时' };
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
      heading.append(node('h4', 'Azure CLI 多账号'), button('刷新视图', () => this.load()));
      this.root.append(heading, node('p', '仅 Owner 可见；凭据留在宿主。default 只读，远程操作使用命名隔离档位。', 'settings-hint'),
        this.error, this.hostList, node('h4', '仓库 → Azure 档位'), this.bindingList);
      this.buildBindingForm();
      this.buildDialog();
    }
    buildBindingForm() {
      const form = node('form', '', 'azure-form auth-binding-form');
      this.repo = field(form, '仓库 owner/repo', { maxLength: 140, required: true });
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
        if (!/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._-]{1,100}$/.test(repo) || !PROFILE.test(profileId)) {
          this.error.textContent = '请填写有效 owner/repo 与小写档位 ID。';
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
      this.link = node('a', '打开 Microsoft 登录页 ↗', 'auth-button');
      this.link.target = '_blank';
      this.link.rel = 'noopener noreferrer';
      this.code = node('code', '', 'azure-device-code');
      this.copy = button('复制设备代码', async () => {
        try { await navigator.clipboard.writeText(this.code.textContent); this.status.textContent = '代码已复制，请仅输入到 Microsoft 登录页面。'; }
        catch { this.status.textContent = '复制失败，请手动选择代码。'; }
      });
      this.cancelButton = button('取消当前操作', () => this.cancel());
      const actions = node('div', '', 'azure-actions');
      actions.append(this.code, this.copy);
      this.dialog.append(heading, this.form, this.status, this.link, actions,
        node('p', '请自行完成 Microsoft 登录与 MFA。关闭弹窗不会取消；取消需等待宿主确认。', 'settings-hint'), this.cancelButton);
      document.body.append(this.dialog);
      this.clearCode();
    }
    async load() {
      if (!this.isOwner()) { this.destroy(); return; }
      const generation = this.generation, sequence = this.loadSequence = (this.loadSequence || 0) + 1;
      this.root.classList.remove('hidden');
      try {
        const data = await this.api('/api/azure/config', { cache: 'no-store', timeoutMs: 12000 });
        if (generation !== this.generation || sequence !== this.loadSequence || !this.isOwner()) return;
        this.bindings = data.bindings || {};
        this.hosts = data.hosts || [];
        this.renderHosts();
        this.renderBindings();
        this.error.textContent = '';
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
          node('p', auth ? `Azure CLI ${auth.cliAvailable ? '可用' : '未检测到'} · ${auth.checkedAt || '等待探测'}`
            : '尚无 Azure 状态，请更新宿主适配器。', 'settings-hint'));
        card.append(head);
        const actions = node('div', '', 'azure-actions');
        const login = button('登录新档位', () => this.openLogin(host.hostId, 'personal'));
        const refresh = button('刷新探测', () => this.begin(host.hostId, 'default', 'refresh'));
        login.disabled = refresh.disabled = !host.online;
        actions.append(login, refresh);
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
      this.code.textContent = '';
      this.link.removeAttribute('href');
      this.link.hidden = this.copy.hidden = true;
    }
    openLogin(hostId, profileId) {
      if (!this.isOwner()) return;
      if (this.submitting || (this.active && !this.active.terminal)) {
        if (!this.dialog.open) this.dialog.showModal();
        return;
      }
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
      this.cancelButton.disabled = true;
      this.status.textContent = `宿主：${hostId}；创建命名档位，不修改原生 default。`;
      this.clearCode();
      if (!this.dialog.open) this.dialog.showModal();
    }
    async begin(hostId, profileId, action, extra = {}) {
      if (!this.isOwner() || this.submitting || (this.active && !this.active.terminal)) return;
      this.submitting = true;
      this.submit.disabled = true;
      const generation = this.generation;
      this.clearCode();
      this.fields.hidden = true;
      this.cancelButton.disabled = true;
      this.status.textContent = '正在发送请求…';
      if (!this.dialog.open) this.dialog.showModal();
      try {
        const operation = await this.api(`/api/azure/hosts/${encodeURIComponent(hostId)}/${action === 'login' ? 'login/start' : 'action'}`, {
          method: 'POST', body: JSON.stringify({ profileId, ...(action === 'login' ? {} : { action }), ...extra }), timeoutMs: 12000,
        });
        if (generation !== this.generation || !this.isOwner()) return;
        this.active = { operationId: operation.operationId, expiresAt: operation.expiresAt, hostId, profileId, terminal: false };
        this.cancelButton.disabled = false;
        await this.poll();
      } catch (error) {
        if (generation === this.generation) {
          this.status.textContent = error.message;
          this.fields.hidden = action !== 'login';
          if (UUID.test(error.data?.operationId || '') && error.data.expiresAt) {
            this.active = { operationId: error.data.operationId, expiresAt: error.data.expiresAt, hostId, profileId, terminal: false };
            this.fields.hidden = true;
            await this.poll();
          }
        }
      } finally { this.submitting = false; this.submit.disabled = false; }
    }
    async poll() {
      clearTimeout(this.timer);
      const active = this.active;
      if (!active || active.terminal || !this.isOwner()) return;
      try {
        const state = await this.api(`/api/azure/operations/${encodeURIComponent(active.operationId)}`, { cache: 'no-store', timeoutMs: 12000 });
        if (this.active !== active || !this.isOwner()) return;
        this.clearCode();
        this.status.textContent = [STATUS[state.status] || '等待状态…', state.error,
          state.profile?.user, state.profile?.subscriptionName].filter(Boolean).join(' · ');
        const uri = deviceUri(state.verificationUri);
        if (state.status === 'code_ready' && uri && /^[A-Z0-9-]{6,20}$/.test(state.userCode || '')) {
          this.code.textContent = state.userCode;
          this.link.href = uri;
          this.link.hidden = this.copy.hidden = false;
        }
        active.terminal = TERMINAL.has(state.status);
        this.cancelButton.disabled = active.terminal;
        if (active.terminal) {
          await this.load();
          if (this.active === active && this.isOwner() && state.status === 'succeeded' && state.profile?.profileId === active.profileId) {
            const host = this.hosts.find((item) => item.hostId === active.hostId);
            if (host) {
              host.azureAuth ||= { profiles: [] };
              host.azureAuth.profiles = [...host.azureAuth.profiles.filter((item) => item.profileId !== active.profileId), state.profile];
              this.renderHosts();
            }
          }
        }
      } catch (error) {
        if (this.active !== active) return;
        this.status.textContent = `${error.message}；将重试查询。`;
        if (Date.now() > Date.parse(active.expiresAt) + 15000 || [401, 403, 404].includes(error.status)) {
          active.terminal = true;
          this.cancelButton.disabled = true;
          this.clearCode();
        }
      } finally {
        if (this.active === active && !active.terminal && this.isOwner()) this.timer = setTimeout(() => this.poll(), 2000);
      }
    }
    async cancel() {
      const active = this.active;
      if (!active || active.terminal || !this.isOwner()) return;
      try {
        await this.api(`/api/azure/operations/${encodeURIComponent(active.operationId)}/cancel`, { method: 'POST', body: '{}', timeoutMs: 12000 });
        if (this.active === active) this.status.textContent = '已请求取消，等待宿主确认…';
      } catch (error) { if (this.active === active) this.status.textContent = error.message; }
    }
    destroy() {
      this.generation++;
      clearTimeout(this.timer);
      this.active = null;
      this.bindings = {};
      this.hosts = [];
      this.clearCode();
      this.editingRepo = '';
      this.hostList.textContent = this.bindingList.textContent = this.status.textContent = this.error.textContent = '';
      this.bindingForm.reset();
      this.form.reset();
      this.root.classList.add('hidden');
      this.dialog.close();
    }
  }
  window.AzureAuthPanel = AzureAuthPanel;
})();
