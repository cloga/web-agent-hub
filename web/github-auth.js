(function () {
  'use strict';
  const PROFILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
  const validProfile = (value) => typeof value === 'string' && PROFILE.test(value)
    && !['default', 'native'].includes(value.toLowerCase());
  const ID = /^[a-zA-Z0-9._-]{1,64}$/;
  const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
  const LABELS = { auth_required: '需要登录 GitHub', pending: '等待宿主机响应…',
    code_ready: '输入设备码完成授权', succeeded: '操作成功', failed: '操作失败',
    cancel_pending: '正在取消，等待送达…', cancelled: '已取消', timed_out: '操作超时，请重试' };
  const LOGIN_SETUP = '请先在 GitHub 多账号治理中配置已启用 Device Flow 的 OAuth App Client ID。';
  const WAIT_FOR_UPDATE = 'Hub 已配置 Client ID；此宿主尚不支持远程下发，请等待适配器热更新后刷新。';
  const INVALID_CLIENT_ID = '请输入 8–80 位公开 Client ID；不要粘贴 Token、PAT 或 Client Secret。';
  const statusError = (error) => String(error || '').includes('device_login_unconfigured') ? LOGIN_SETUP : error;
  function node(tag, text = '', className = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  function button(text, handler, primary = false) {
    const element = node('button', text, primary ? 'btn-primary' : 'btn-ghost auth-button');
    element.type = 'button';
    element.addEventListener('click', handler);
    return element;
  }
  function badge(text, positive) {
    const el = node('span', text, 'auth-status');
    if (positive) el.dataset.state = 'positive';
    return el;
  }
  function input(form, title, maxLength, pattern = '') {
    const label = node('label', title), element = node('input', '', 'text-input');
    element.maxLength = maxLength;
    element.required = true;
    element.autocomplete = 'off';
    element.spellcheck = false;
    if (pattern) element.pattern = pattern;
    label.append(element);
    form.append(label);
    return element;
  }
  function deviceState(state) {
    return state.status === 'code_ready' && state.verificationUri === 'https://github.com/login/device'
      && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(state.userCode || '');
  }
  class GitHubAuthController {
    constructor({ root, api, isOwner, hostTooltip, onChange = () => {}, hostName = (id) => id }) {
      this.root = root;
      this.api = api;
      this.isOwner = isOwner;
      this.onChange = onChange;
      this.hostName = hostName;
      this.hostTooltip = hostTooltip;
      this.entries = new Map();
      this.settingsEntries = new Map();
      this.bindings = {};
      this.generation = 0;
    }
    key(entry) { return JSON.stringify([entry.sessionId || '', entry.hostId, entry.profileId]); }
    hostFor(entry) { return this.hosts?.find((host) => host.hostId === entry.hostId); }
    canDeviceLogin(host) {
      return host?.online === true && (host.githubAuth?.deviceLoginConfigured === true
        || (this.hubDeviceLoginConfigured && host.githubAuth?.supportsRemoteClientId === true));
    }
    loginHint(host) {
      if (!host.online) return '宿主离线，恢复在线后可重试。';
      return this.hubDeviceLoginConfigured ? WAIT_FOR_UPDATE : LOGIN_SETUP;
    }
    loadCardHosts() {
      if (this.cardHostsPending) return;
      const pending = this.cardHostsPending = this.load();
      void pending.then(() => {
        if (this.cardHostsPending !== pending) return;
        this.cardHostsPending = null;
        this.changed();
      });
    }
    changed(entry) {
      if (entry?.settings) {
        this.updateHostOperation(entry.hostId);
        if (entry === this.dialogEntry) this.renderDialog();
      } else this.onChange();
    }
    hasCards(sessionId) {
      return this.isOwner() && [...this.entries.values()].some((entry) => entry.sessionId === sessionId && !entry.dismissed);
    }
    handleEvent(envelope) {
      if (!this.isOwner() || envelope.type !== 'github.auth_status') return false;
      const payload = envelope.payload || {}, hostId = envelope.hostId || payload.hostId;
      const sessionId = envelope.sessionId || payload.sessionId;
      if (!ID.test(hostId || '') || !ID.test(sessionId || '') || !validProfile(payload.profileId)
        || !['auth_required', 'authenticated', 'error'].includes(payload.status)) return false;
      const key = this.key({ sessionId, hostId, profileId: payload.profileId });
      let entry = this.entries.get(key);
      const evidenceAt = Date.parse(envelope.ts) || Date.now();
      if (entry && evidenceAt < (entry.evidenceAt || 0)) return false;
      if (!entry) {
        if (this.entries.size >= 128) {
          const removable = [...this.entries].find(([, item]) => !item.active);
          if (!removable) return false;
          this.entries.delete(removable[0]);
        }
        entry = { sessionId, hostId, profileId: payload.profileId, status: 'auth_required' };
        this.entries.set(key, entry);
      }
      entry.evidenceAt = evidenceAt;
      entry.displayName = typeof payload.displayName === 'string' ? payload.displayName.slice(0, 80) : this.hostName(hostId);
      if (typeof payload.repo === 'string') entry.repo = payload.repo.slice(0, 140);
      if (!entry.active && !entry.submitting) {
        const authenticated = payload.status === 'authenticated';
        entry.status = authenticated ? 'succeeded' : 'auth_required';
        entry.login = authenticated && typeof payload.login === 'string' ? payload.login.slice(0, 39) : '';
      }
      if (entry.status === 'auth_required') this.loadCardHosts();
      this.changed();
      return true;
    }
    restoreSession(session) {
      if (!this.isOwner() || !session || !Array.isArray(session.githubAuthStatuses)) return;
      for (const envelope of session.githubAuthStatuses.slice(0, 16)) {
        if (envelope?.sessionId === session.sessionId && Number.isFinite(Date.parse(envelope.ts))) this.handleEvent(envelope);
      }
    }
    renderTo(container, sessionId) {
      if (!this.isOwner()) return;
      for (const entry of this.entries.values()) {
        if (entry.sessionId !== sessionId || entry.dismissed) continue;
        const row = node('div', '', 'msg-row assistant mcp-auth-row');
        row.dataset.githubAuthKey = this.key(entry);
        const card = node('section', '', 'mcp-auth-card github-auth-card');
        card.dataset.status = entry.status === 'succeeded' ? 'connected' : entry.active || entry.submitting ? 'connecting' : 'auth_required';
        card.setAttribute('aria-label', `GitHub ${entry.profileId}`);
        const head = node('div', '', 'mcp-auth-card-head');
        const identity = node('div', '', 'mcp-auth-card-identity');
        const icon = node('span', '', 'mcp-auth-card-icon');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.8');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M9 5 2 12l7 7m6-14 7 7-7 7');
        svg.append(path);
        icon.append(svg);
        const meta = node('div', '', 'mcp-auth-card-text');
        const title = node('div', entry.status === 'succeeded' && entry.login
          ? `已登录 ${entry.login}` : LABELS[entry.status] || LABELS.auth_required, 'mcp-auth-card-title');
        title.setAttribute('role', 'status');
        title.setAttribute('aria-live', 'polite');
        const displayName = entry.displayName || this.hostName(entry.hostId);
        const subtitle = node('p', `${displayName} · ${entry.profileId}${entry.repo ? ` · ${entry.repo}` : ''}`,
          'mcp-auth-card-subtitle');
        subtitle.title = this.hostTooltip({ hostId: entry.hostId, displayName });
        meta.append(title, subtitle);
        identity.append(icon, meta);
        head.append(identity);
        card.append(head);
        const actions = node('div', '', 'mcp-auth-card-actions github-auth-actions');
        if (deviceState(entry) && entry.active) {
          card.append(node('code', entry.userCode, 'github-device-code'));
          actions.append(button('复制代码', async () => {
            try {
              await navigator.clipboard.writeText(entry.userCode);
              entry.notice = '代码已复制';
            } catch { entry.notice = '复制失败，请手动选择代码'; }
            if (this.entries.get(this.key(entry)) === entry) this.changed();
          }));
          const link = node('a', '前往 GitHub 授权 ↗', 'btn-primary');
          link.href = 'https://github.com/login/device';
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          actions.append(link);
        }
        if (entry.active) {
          const cancel = button('取消', () => this.cancel(entry));
          cancel.disabled = Boolean(entry.cancelling);
          actions.append(cancel);
        } else if (entry.status !== 'succeeded') {
          const login = button('登录 GitHub', () => this.begin(entry, 'login'), true);
          const host = this.hostFor(entry);
          login.disabled = Boolean(entry.submitting) || !this.canDeviceLogin(host);
          if (host && !this.canDeviceLogin(host)) card.append(node('p', this.loginHint(host), 'settings-hint'));
          actions.append(button('刷新宿主状态', () => this.loadCardHosts()));
          actions.append(login);
        }
        if (!entry.active && !entry.submitting) actions.append(button('忽略', () => { entry.dismissed = true; this.changed(); }));
        card.append(actions);
        if (entry.notice) card.append(node('p', entry.notice, 'settings-hint'));
        if (entry.error) card.append(node('p', entry.error, 'mcp-auth-card-error'));
        row.append(card);
        container.append(row);
      }
    }
    clearCode(entry) { delete entry.userCode; delete entry.verificationUri; }
    endOperation(entry, status) {
      clearTimeout(entry.timer);
      entry.active = null;
      entry.cancelPending = false;
      entry.cancelling = false;
      entry.status = status;
      this.clearCode(entry);
    }
    async begin(entry, action) {
      if (!this.isOwner() || entry.active || entry.submitting) return;
      if (action === 'login' && !this.canDeviceLogin(this.hostFor(entry))) return;
      const generation = this.generation;
      entry.submitting = true;
      entry.status = 'pending';
      entry.error = entry.notice = '';
      this.clearCode(entry);
      this.changed(entry);
      try {
        const operation = await this.api(`/api/github-auth/hosts/${encodeURIComponent(entry.hostId)}/${action === 'login' ? 'login' : 'action'}`, {
          method: 'POST', body: JSON.stringify({ profileId: entry.profileId,
            ...(action === 'login' ? {} : { action }),
            ...(entry.sessionId ? { sessionId: entry.sessionId } : {}), ...(entry.repo ? { repo: entry.repo } : {}) }),
          timeoutMs: 12000,
        });
        if (generation !== this.generation || !this.isOwner()) return;
        if (!UUID.test(operation.operationId || '') || !Number.isFinite(Date.parse(operation.expiresAt))) throw new Error('无效的登录操作响应');
        entry.active = { operationId: operation.operationId, expiresAt: operation.expiresAt };
        await this.poll(entry);
      } catch (error) {
        if (generation === this.generation && this.isOwner()) { entry.status = 'failed'; entry.error = statusError(error.message); }
      } finally {
        if (generation === this.generation) { entry.submitting = false; this.changed(entry); }
      }
    }
    async poll(entry) {
      clearTimeout(entry.timer);
      const active = entry.active, generation = this.generation;
      if (!active || !this.isOwner()) return;
      const current = () => generation === this.generation && this.isOwner() && entry.active === active;
      try {
        if (Date.parse(active.expiresAt) <= Date.now()) {
          this.endOperation(entry, 'timed_out');
          this.changed(entry);
          return;
        }
        const state = await this.api(`/api/github-auth/operations/${encodeURIComponent(active.operationId)}`,
          { cache: 'no-store', timeoutMs: 12000 });
        if (!current()) return;
        if (state.operationId !== active.operationId || state.hostId !== entry.hostId || state.profileId !== entry.profileId
          || !['pending', 'code_ready', ...TERMINAL].includes(state.status)) throw new Error('无效的登录状态响应');
        this.clearCode(entry);
        entry.status = entry.cancelPending ? 'cancel_pending' : state.status;
        if (!entry.cancelPending) entry.error = statusError(state.error) || '';
        if (Date.parse(active.expiresAt) <= Date.now()) {
          this.endOperation(entry, 'timed_out');
          return;
        }
        if (state.status === 'code_ready' && !entry.cancelPending) {
          if (!deviceState(state)) throw new Error('无效的 GitHub 设备码');
          entry.userCode = state.userCode;
          entry.verificationUri = state.verificationUri;
        }
        if (state.status === 'cancelled' && entry.cancelPending) {
          await this.cancel(entry);
        } else if (TERMINAL.has(state.status)) {
          this.endOperation(entry, state.status);
          entry.notice = '';
          entry.login = typeof state.profile?.login === 'string' ? state.profile.login : '';
          entry.evidenceAt = Math.max(entry.evidenceAt || 0, Date.parse(state.profile?.checkedAt) || Date.now());
          await this.load();
        }
      } catch (error) {
        if (!current()) return;
        if ([401, 403, 404].includes(error.status)) {
          this.endOperation(entry, 'failed');
          entry.error = error.message;
        } else entry.error = `${error.message}；将重试查询`;
      } finally {
        if (generation === this.generation && this.isOwner()) {
          this.changed(entry);
          if (entry.active === active) entry.timer = setTimeout(() => this.poll(entry),
            Math.max(0, Math.min(2000, Date.parse(active.expiresAt) - Date.now())));
        }
      }
    }
    async cancel(entry) {
      const active = entry.active, generation = this.generation;
      if (!active || entry.cancelling || !this.isOwner()) return;
      entry.cancelling = true;
      entry.cancelPending = true;
      entry.status = 'cancel_pending';
      this.clearCode(entry);
      this.changed(entry);
      try {
        const result = await this.api(`/api/github-auth/hosts/${encodeURIComponent(entry.hostId)}/operations/${encodeURIComponent(active.operationId)}/cancel`,
          { method: 'POST', body: '{}', timeoutMs: 12000 });
        if (generation !== this.generation || entry.active !== active) return;
        if (result?.cancelDelivered === false) return;
        this.endOperation(entry, 'cancelled');
        entry.notice = entry.error = '';
      } catch (error) {
        if (generation === this.generation && entry.active === active) entry.error = error.message;
      } finally {
        if (generation === this.generation && (!entry.active || entry.active === active)) {
          entry.cancelling = false;
          this.changed(entry);
        }
      }
    }
    buildPanel() {
      if (this.panelBuilt || !this.root) return;
      this.panelBuilt = true;
      const heading = node('div', '', 'section-row');
      heading.append(node('h4', 'GitHub 多账号治理'), button('刷新视图', () => this.load()));
      this.panelError = node('p', '', 'settings-hint');
      this.panelError.setAttribute('role', 'status');
      this.hostList = node('div');
      this.bindingList = node('div');
      const form = node('form', '', 'azure-form github-auth-form auth-binding-form');
      const repo = input(form, '仓库 owner/repo 或 owner/*', 140);
      const profile = input(form, '绑定 profile', 48, PROFILE.source);
      repo.placeholder = 'example-owner/* 或 example-owner/web-agent-hub';
      profile.placeholder = '如 example-owner';
      this.profileOptions = node('datalist');
      this.profileOptions.id = 'github-binding-profile-options';
      profile.setAttribute('list', this.profileOptions.id);
      const actions = node('div', '', 'azure-actions');
      const save = node('button', '保存绑定', 'auth-button');
      save.type = 'submit';
      actions.append(save);
      form.append(this.profileOptions, actions);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        save.disabled = true;
        if (await this.saveBindings({ ...this.bindings, [repo.value.trim().toLowerCase()]: { profileId: profile.value.trim() } })) form.reset();
        save.disabled = false;
      });
      this.root.append(heading, node('p', '凭据仅保留在宿主机隔离 profile；无需提前登录。精确仓库绑定优先于 owner/*。', 'settings-hint'),
        this.buildOauthForm(), this.panelError, this.hostList, node('h4', '仓库 → GitHub profile'),
        node('p', '绑定后，对应仓库的 gh 和 PR 操作会使用此隔离账号。', 'settings-hint'), this.bindingList, form);
      this.buildDialog();
    }
    buildOauthForm() {
      const form = node('form', '', 'azure-form github-auth-form');
      this.oauthInput = input(form, '全局 GitHub OAuth App Client ID（一次配置、全节点通用）', 80);
      this.oauthInput.value = this.oauthClientId || '';
      this.oauthInput.required = false;
      this.oauthInput.removeAttribute('maxlength');
      this.oauthInput.setAttribute('aria-describedby', 'github-oauth-public-id-hint');
      this.oauthBadge = badge('', false);
      this.oauthBadge.setAttribute('role', 'status');
      const hint = node('p', INVALID_CLIENT_ID, 'settings-hint');
      hint.id = 'github-oauth-public-id-hint';
      const guide = node('ol', '', 'settings-hint');
      const link = node('a', '打开 GitHub 开发者设置 ↗', 'auth-button');
      link.href = 'https://github.com/settings/developers';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      guide.append(node('li', '在 GitHub 开发者设置创建 OAuth App（首页和回调 URL 可填此 Hub 地址；设备流不走回调）。'),
        node('li', '在该 App 设置中启用 Device Flow。'), node('li', '复制公开 Client ID 到这里并保存。'));
      const actions = node('div', '', 'azure-actions');
      this.oauthSave = node('button', '保存 Client ID', 'auth-button');
      this.oauthSave.type = 'submit';
      this.oauthClear = button('清除 Client ID', () => this.saveOauthClient(''));
      actions.append(this.oauthSave, this.oauthClear, link);
      form.append(this.oauthBadge, hint, guide, actions);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const value = this.oauthInput.value.trim();
        if (!/^[a-zA-Z0-9._-]{8,80}$/.test(value) || /^(?:gh[pousr]_|github_pat_|[a-f0-9]{40}$)/i.test(value)) {
          this.panelError.textContent = INVALID_CLIENT_ID;
          return;
        }
        void this.saveOauthClient(value);
      });
      this.renderOauthClient();
      return form;
    }
    applyOauthClient(data) {
      const previous = this.oauthClientId || '';
      this.oauthClientId = data.oauthClientId || '';
      this.oauthClientIdSource = data.oauthClientIdSource;
      this.hubDeviceLoginConfigured = data.hubDeviceLoginConfigured === true;
      if (this.oauthInput?.value === previous) this.oauthInput.value = this.oauthClientId;
      this.renderOauthClient();
    }
    renderOauthClient() {
      if (!this.oauthBadge) return;
      this.oauthBadge.textContent = this.hubDeviceLoginConfigured
        ? (this.oauthClientIdSource === 'hub_env' ? '已配置 · Hub 环境变量' : '已配置 · 网页设置')
        : '未配置';
      if (this.hubDeviceLoginConfigured) this.oauthBadge.dataset.state = 'positive';
      else delete this.oauthBadge.dataset.state;
      this.oauthSave.disabled = Boolean(this.oauthSaving);
      this.oauthClear.disabled = Boolean(this.oauthSaving) || !this.oauthClientId;
    }
    async saveOauthClient(oauthClientId) {
      if (!this.isOwner() || this.oauthSaving) return;
      const generation = this.generation;
      this.oauthSaving = true;
      this.renderOauthClient();
      try {
        const data = await this.api('/api/github-auth/oauth-client', {
          method: 'PUT', body: JSON.stringify({ oauthClientId }), timeoutMs: 12000,
        });
        if (generation !== this.generation || !this.isOwner()) return;
        this.oauthRevision = (this.oauthRevision || 0) + 1;
        this.applyOauthClient(data);
        this.oauthInput.value = this.oauthClientId;
        this.panelError.textContent = oauthClientId ? 'Client ID 已保存' : '已清除网页保存的 Client ID';
        this.renderHosts();
        this.renderDialog();
        this.changed();
      } catch (error) {
        if (generation === this.generation && this.isOwner()) {
          this.panelError.textContent = String(error.message).includes('invalid_oauth_client_id') ? INVALID_CLIENT_ID : error.message;
        }
      } finally {
        if (generation === this.generation) {
          this.oauthSaving = false;
          this.renderOauthClient();
        }
      }
    }
    buildDialog() {
      const dialog = this.dialog = node('dialog', '', 'azure-auth-dialog github-settings-dialog');
      dialog.setAttribute('aria-label', 'GitHub 远程认证');
      const heading = node('div', '', 'section-row');
      const close = this.dialogClose = button('关闭', () => dialog.close());
      heading.append(node('h3', 'GitHub 远程认证'), close);
      this.dialogHost = node('p', '', 'settings-hint');
      const form = this.dialogForm = node('form', '', 'azure-form auth-login-form');
      this.newProfile = input(form, '账号 profile', 48, PROFILE.source);
      this.newProfile.placeholder = '如 example-owner';
      const submit = this.dialogSubmit = node('button', '开始设备码登录', 'btn-primary');
      submit.type = 'submit';
      form.append(submit);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const profileId = this.newProfile.value.trim();
        if (!validProfile(profileId)) {
          this.dialogStatus.textContent = '请使用 1–48 位字母、数字、.、_、- 的命名 profile；default/native 不可远程修改。';
          return;
        }
        this.startSettingsOperation(this.dialogTarget, profileId, 'login');
      });
      this.dialogStatus = node('p', '', 'settings-hint');
      this.dialogStatus.setAttribute('role', 'status');
      this.dialogStatus.setAttribute('aria-live', 'polite');
      this.dialogCode = node('code', '', 'azure-device-code github-device-code');
      const copy = button('复制代码', async () => {
        const entry = this.dialogEntry;
        if (!this.isOwner() || !entry?.active || !deviceState(entry)) return;
        try {
          await navigator.clipboard.writeText(entry.userCode);
          entry.notice = '代码已复制';
        } catch { entry.notice = '复制失败，请手动选择代码'; }
        this.changed(entry);
      });
      const link = this.dialogLink = node('a', '前往 GitHub 授权 ↗', 'auth-button');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      this.dialogDevices = node('div', '', 'azure-actions');
      this.dialogDevices.append(this.dialogCode, copy, link);
      this.dialogCancel = button('取消', () => {
        if (this.dialogEntry?.active) this.cancel(this.dialogEntry);
        else dialog.close();
      });
      const actions = node('div', '', 'azure-actions');
      actions.append(this.dialogCancel);
      dialog.append(heading, this.dialogHost, form, this.dialogStatus, this.dialogDevices,
        node('p', '关闭弹窗不会取消进行中的操作；可从同一节点重新打开。', 'settings-hint'), actions);
      dialog.addEventListener('close', () => {
        if (dialog.open) return;
        this.dialogCode.textContent = '';
        this.dialogLink.removeAttribute('href');
        const trigger = this.dialogTrigger;
        if (this.isOwner() && trigger && (!trigger.isConnected || trigger.disabled)) {
          (this.hostAddButtons.get(this.dialogTarget.hostId) || this.root).focus();
        }
      });
      document.body.append(dialog);
    }
    renderDialog() {
      if (!this.dialog?.open || !this.isOwner()) return;
      const entry = this.dialogEntry;
      const hasCode = Boolean(entry?.active && deviceState(entry));
      const hideCancel = Boolean(entry && !entry.active);
      if ((!hasCode && this.dialogDevices.contains(document.activeElement))
          || ((hideCancel || entry?.cancelling) && document.activeElement === this.dialogCancel)) this.dialogClose.focus();
      const host = this.hosts?.find(({ hostId }) => hostId === this.dialogTarget?.hostId);
      this.dialogSubmit.disabled = !this.canDeviceLogin(host);
      const status = entry ? [LABELS[entry.status], entry.notice, entry.error].filter(Boolean).join(' · ')
        : host && !this.canDeviceLogin(host) ? this.loginHint(host) : '';
      if (this.dialogStatus.textContent !== (status || '')) this.dialogStatus.textContent = status || '';
      this.dialogForm.hidden = Boolean(entry);
      this.dialogDevices.hidden = !hasCode;
      this.dialogCode.textContent = hasCode ? entry.userCode : '';
      if (hasCode) this.dialogLink.href = entry.verificationUri;
      else this.dialogLink.removeAttribute('href');
      this.dialogCancel.hidden = hideCancel;
      this.dialogCancel.disabled = Boolean(entry?.cancelling);
    }
    openSettingsDialog(host, trigger, profileId, action = 'login') {
      const previous = this.pendingSettingsOperation(host.hostId);
      if (!this.isOwner() || (!previous && !host.online) || (profileId && !validProfile(profileId))) return;
      this.dialogTrigger = trigger;
      this.dialogTarget = host;
      this.dialogEntry = previous;
      this.dialogHost.textContent = [host.displayName || host.hostId, previous?.profileId].filter(Boolean).join(' · ');
      this.dialogHost.title = this.hostTooltip(host);
      this.newProfile.value = '';
      this.dialog.showModal();
      this.renderDialog();
      if (this.dialogEntry) this.dialogClose.focus();
      else if (profileId) this.startSettingsOperation(host, profileId, action);
      else this.newProfile.focus();
    }
    startSettingsOperation(host, profileId, action) {
      const currentHost = this.hosts?.find(({ hostId }) => hostId === host?.hostId);
      if (!this.isOwner() || !this.dialog.open || !currentHost?.online || !validProfile(profileId)) return;
      if (action === 'login' && !this.canDeviceLogin(currentHost)) {
        this.dialogStatus.textContent = this.loginHint(currentHost);
        return;
      }
      const entry = this.dialogEntry = { settings: true, hostId: host.hostId, profileId };
      this.dialogHost.textContent = `${host.displayName || host.hostId} · ${profileId}`;
      this.settingsEntries.set(host.hostId, entry);
      this.dialogClose.focus();
      this.begin(entry, action);
    }
    pendingSettingsOperation(hostId) {
      const entry = this.settingsEntries.get(hostId);
      return entry?.active || entry?.submitting ? entry : null;
    }
    updateHostOperation(hostId) {
      const add = this.hostAddButtons?.get(hostId);
      if (!add) return;
      const pending = Boolean(this.pendingSettingsOperation(hostId));
      const entry = this.settingsEntries.get(hostId);
      add.textContent = pending ? '查看进行中的操作' : '+ 添加账号';
      add.disabled = !pending && (add.dataset.offline === 'true' || add.dataset.loginUnconfigured === 'true');
      const card = add.closest('.azure-host');
      for (const control of card.querySelectorAll('[data-profile-action]')) control.disabled = pending;
      const notice = card.querySelector('.github-host-notice');
      const failure = !pending && (entry?.status === 'failed' || entry?.status === 'timed_out');
      const text = failure ? [entry.profileId, LABELS[entry.status], entry.error].filter(Boolean).join(' · ') : '';
      if (notice.textContent !== text) notice.textContent = text;
    }
    async load() {
      if (!this.isOwner()) return;
      const generation = this.generation, sequence = this.loadSequence = (this.loadSequence || 0) + 1;
      const oauthRevision = this.oauthRevision;
      try {
        const data = await this.api('/api/github-auth/config', { cache: 'no-store', timeoutMs: 12000 });
        if (generation !== this.generation || sequence !== this.loadSequence || !this.isOwner()) return;
        this.bindings = data.bindings || {};
        this.hosts = data.hosts || [];
        if (oauthRevision === this.oauthRevision) this.applyOauthClient(data);
        if (this.panelBuilt) {
          this.panelError.textContent = '';
          this.renderHosts();
          this.renderBindings();
          this.renderDialog();
        }
      } catch (error) {
        if (generation !== this.generation || !this.isOwner()) return;
        if (this.panelError) this.panelError.textContent = error.message;
        else {
          for (const entry of this.entries.values()) if (entry.status === 'succeeded') entry.notice = `状态同步失败：${error.message}`;
        }
      }
    }
    async openPanel() {
      if (!this.isOwner()) return;
      this.buildPanel();
      this.root.classList.remove('hidden');
      await this.load();
      this.changed();
    }
    renderHosts() {
      this.hostList.textContent = '';
      this.hostAddButtons = new Map();
      const profiles = new Set(), signedIn = new Map();
      for (const host of this.hosts || []) {
        const signedInHere = new Set();
        for (const profile of host.githubAuth?.profiles || []) {
          if (!validProfile(profile.profileId)) continue;
          profiles.add(profile.profileId);
          if (profile.status === 'authenticated') signedInHere.add(profile.profileId);
        }
        for (const id of signedInHere) signedIn.set(id, (signedIn.get(id) || 0) + 1);
      }
      this.profileOptions.replaceChildren(...[...profiles].sort().map((id) => node('option', id)));
      for (const host of this.hosts || []) {
        const section = node('section', '', 'azure-host');
        const head = node('header', '', 'auth-host-head');
        const title = node('h5', host.displayName || host.hostId);
        head.title = title.title = this.hostTooltip(host);
        title.id = `github-auth-host-${host.hostId}`;
        const add = button('+ 添加账号', (event) => this.openSettingsDialog(host, event.currentTarget));
        add.setAttribute('aria-describedby', title.id);
        add.classList.add('auth-host-action');
        if (!host.online) add.dataset.offline = 'true';
        if (!this.canDeviceLogin(host)) add.dataset.loginUnconfigured = 'true';
        this.hostAddButtons.set(host.hostId, add);
        const accounts = host.githubAuth?.profiles || [];
        const shared = accounts.filter((item) => item.status === 'authenticated' && signedIn.get(item.profileId) > 1)
          .map((item) => item.profileId);
        const cli = host.githubAuth ? `GitHub CLI ${host.githubAuth.cliAvailable ? '可用' : '不可用'}` : '尚无 GitHub CLI 状态。';
        head.append(title, badge(host.online ? '在线' : '离线', host.online), add,
          node('p', [cli, shared.length && `其他节点也登录了同名档位：${shared.join('、')}`].filter(Boolean).join(' · '), 'settings-hint'));
        if (host.online && !this.canDeviceLogin(host)) head.append(node('p', this.loginHint(host), 'settings-hint'));
        const notice = node('p', '', 'settings-hint github-host-notice');
        notice.setAttribute('role', 'status');
        section.append(head, notice);
        for (const item of accounts) {
          const row = node('div', '', 'azure-profile'), actions = node('div', '', 'github-auth-actions');
          const info = node('div', '', 'auth-item-title auth-profile-info');
          const authenticated = item.status === 'authenticated';
          info.append(node('strong', item.profileId),
            badge(authenticated ? ['已登录', item.login].filter(Boolean).join(' ') : item.status === 'error' ? '探测失败' : '未登录', authenticated));
          row.append(info);
          for (const [label, action] of [[authenticated ? '重新登录' : '登录', 'login'], ['刷新', 'refresh'], ['退出登录', 'logout']]) {
            const control = button(label, (event) => {
              if (action !== 'logout' || window.confirm(`确认退出隔离 profile ${item.profileId}？`)) {
                this.openSettingsDialog(host, event.currentTarget, item.profileId, action);
              }
            });
            control.disabled = !host.online || !validProfile(item.profileId) || (action === 'login' && !this.canDeviceLogin(host));
            if (!control.disabled) control.dataset.profileAction = '';
            actions.append(control);
          }
          row.append(actions);
          section.append(row);
        }
        this.hostList.append(section);
        this.updateHostOperation(host.hostId);
      }
    }
    renderBindings() {
      this.bindingList.textContent = '';
      for (const [repo, binding] of Object.entries(this.bindings)) {
        const row = node('div', '', 'azure-binding');
        row.append(node('span', `${repo} → ${binding.profileId}`), button('移除', async () => {
          const next = { ...this.bindings }; delete next[repo]; await this.saveBindings(next);
        }));
        this.bindingList.append(row);
      }
    }
    async saveBindings(bindings) {
      if (!this.isOwner() || this.saving) return false;
      const generation = this.generation;
      this.saving = true;
      try {
        const result = await this.api('/api/github-auth/bindings', { method: 'PUT', body: JSON.stringify({ bindings }), timeoutMs: 12000 });
        if (generation !== this.generation || !this.isOwner()) return false;
        this.bindings = result.bindings;
        this.renderBindings();
        this.panelError.textContent = '绑定已保存';
        return true;
      } catch (error) {
        if (generation === this.generation) this.panelError.textContent = error.message;
        return false;
      } finally { this.saving = false; }
    }
    destroy() {
      this.generation++;
      for (const entry of [...this.entries.values(), ...this.settingsEntries.values()]) { clearTimeout(entry.timer); this.clearCode(entry); }
      this.entries.clear();
      this.settingsEntries.clear();
      this.dialog?.remove();
      this.dialog = this.dialogEntry = this.dialogTarget = this.dialogTrigger = null;
      this.hostAddButtons?.clear();
      this.bindings = {};
      this.hosts = [];
      this.oauthClientId = this.oauthClientIdSource = '';
      this.hubDeviceLoginConfigured = this.oauthSaving = false;
      this.oauthInput = this.oauthBadge = null;
      this.cardHostsPending = null;
      if (this.root) { this.root.textContent = ''; this.root.classList.add('hidden'); }
      this.panelBuilt = false;
    }
  }
  window.GitHubAuthController = GitHubAuthController;
})();
