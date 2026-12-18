(function () {
  'use strict';
  const PROFILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
  const validProfile = (value) => typeof value === 'string' && PROFILE.test(value)
    && !['default', 'native'].includes(value.toLowerCase());
  const ID = /^[a-zA-Z0-9._-]{1,64}$/;
  const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
  const LABELS = { auth_required: '需要登录 GitHub', error: 'GitHub 状态检查失败', pending: '等待宿主机响应…',
    code_ready: '输入设备码完成授权', succeeded: '操作成功', failed: '操作失败',
    cancel_pending: '正在取消，等待送达…', cancelled: '已取消', timed_out: '操作超时，请重试' };
  const AUTH_EVENTS = {
    login_started: '开始登录', login_succeeded: '已保存登录凭据', login_failed: '登录失败',
    refresh_succeeded: '已刷新令牌', refresh_failed: '令牌刷新失败', refresh_skipped_reused: '复用同机已更新的令牌',
    probe_transition: '状态变化', probe_error: '探测异常', logout: '退出登录',
  };
  const AUTH_STATES = { authenticated: '已登录', auth_required: '未登录', error: '异常' };
  const AUTH_REASONS = {
    github_auth_required: '无有效登录', github_unauthorized: '凭据被拒绝', github_etimedout: '请求超时',
    github_dns_failed: 'DNS 解析失败', github_connection_refused: '连接被拒绝', github_tls_failed: 'TLS 校验失败',
    github_api_failed: 'GitHub 探测失败', github_token_expired: '令牌已过期', github_refresh_expired: '刷新令牌已过期',
    github_refresh_rejected: '刷新被拒绝', github_refresh_unavailable: '刷新服务暂不可用',
    cli_unavailable: 'gh 不可用', cli_upgrade_required: '需升级 gh', device_login_unconfigured: '设备登录未配置',
    login_failed: '登录失败', cancelled: '已取消', invalid_refresh_configuration: '刷新配置无效',
    bad_refresh_token: '刷新令牌无效', incorrect_client_credentials: 'OAuth 客户端无效',
    invalid_grant: '授权已失效', access_denied: '授权被拒绝', expired_token: '授权已过期',
  };
  const labelFor = (labels, key) => Object.hasOwn(labels, key) ? labels[key] : '';
  const fingerprint = (value) => typeof value === 'string' && /^[a-f0-9]{8}$/.test(value) ? `fp:${value}` : '';
  const httpStatus = (value) => Number.isInteger(value) && value >= 100 && value <= 599 ? `HTTP ${value}` : '';
  const displayTime = (value) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '';
  const machineLabel = (host) => host.machine || host.displayName?.trim() || host.hostId;
  const LOGIN_SETUP = '请先在 GitHub 多账号治理中配置已启用 Device Flow 的 OAuth App Client ID。';
  const WAIT_FOR_UPDATE = 'Hub 已配置 Client ID；此宿主尚不支持远程下发，请等待适配器热更新后刷新。';
  const LOGIN_UNAVAILABLE = '当前同机暂无可用的登录节点，请检查宿主状态后刷新重试。';
  const INVALID_CLIENT_ID = '请输入 8–80 位公开 Client ID；不要粘贴 Token、PAT 或 Client Secret。';
  const CLI_UPGRADE_REQUIRED = '宿主机 GitHub CLI (gh) 版本过旧，不支持 --no-refresh / --json；请先在宿主机升级 gh（如 winget upgrade --id GitHub.cli -e）后再点「刷新」或重试。';
  const CLI_UPGRADE_HINT = '请先在宿主机升级 GitHub CLI（如 winget upgrade --id GitHub.cli -e），升级后点击「刷新」即可生效。';
  const PROBE_TIMEOUT_HINT = '宿主机 GitHub 状态探测超时（可能当前负载较高），本地凭据未丢失，稍后点击「刷新」或等待自动恢复。';
  const PROBE_ERROR_HINT = '未能确认宿主机的 GitHub 登录状态。这不代表本地凭据丢失，无需重新登录。';
  const PROFILE_BUSY_FALLBACK = '该账号当前已有进行中的认证操作（最长 10 分钟后自动释放），可稍后重试或取消原操作。';
  const PROFILE_BUSY_EXPIRED = '原认证锁已到期，现在可以重试。';
  const DISPATCH_UNCERTAIN = '无法确认认证请求是否送达。可恢复查看或取消原操作。';
  const RULE_ONE_WARNING = '另一台机器最近用同一 OAuth 应用登录，已超过 60 秒。若达到 GitHub 上限，未使用的旧令牌可能先被回收；请先确认其他机器仍能访问 GitHub。';
  const RECENT_LOGIN_MS = 24 * 60 * 60 * 1000;
  const hasCrossMachineLoginRisk = (summary, target, now = Date.now()) => Boolean(target?.deviceLoginClientId
    && summary?.clients?.find((client) => client.clientId === target.deviceLoginClientId)?.recentLogins?.some((login) => {
      const age = now - Date.parse(login.completedAt);
      const sameMachine = login.machineGroupId ? login.machineGroupId === target.machineGroupId
        : !target.machineGroupId && login.hostId === target.hostId;
      return !sameMachine && age > 60000 && age <= RECENT_LOGIN_MS;
    }));
  const BINDING_ERRORS = {
    personal_binding_unavailable: '个人仓绑定不可用：请确认宿主机在线且该 GitHub.com 账号已登录、无重复档位。',
    github_binding_exists: '此仓库通配规则已有绑定，未覆盖原规则。',
    github_binding_limit: '已达到 64 条绑定上限，请先移除不再使用的绑定。',
  };
  const formatCountdown = (ms) => {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  };
  const isProfileBusyError = (error) => {
    if (!error) return false;
    if (typeof error === 'string') return error.includes('profile_busy');
    return error.data?.error === 'profile_busy' || String(error.message || '').includes('profile_busy');
  };
  const parseProfileBusy = (error) => {
    const data = (error && typeof error === 'object' && error.data && typeof error.data === 'object') ? error.data : {};
    const rawOp = data.activeOperation && typeof data.activeOperation === 'object' ? data.activeOperation : null;
    const activeOperation = rawOp && UUID.test(rawOp.operationId || '') && Number.isFinite(Date.parse(rawOp.expiresAt || ''))
      ? {
          operationId: rawOp.operationId,
          action: typeof rawOp.action === 'string' ? rawOp.action : '',
          status: typeof rawOp.status === 'string' ? rawOp.status : 'pending',
          expiresAt: rawOp.expiresAt,
          ...(ID.test(rawOp.representativeHostId || '') ? { representativeHostId: rawOp.representativeHostId } : {}),
        }
      : null;
    const dispatchUncertain = data.error === 'dispatch_failed' && Boolean(activeOperation);
    if (!dispatchUncertain && !isProfileBusyError(error)) return null;
    let expiresAtMs = Date.parse(data.expiresAt || '');
    if (!Number.isFinite(expiresAtMs) && activeOperation) expiresAtMs = Date.parse(activeOperation.expiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      const retrySec = Number(data.retryAfterSec);
      if (Number.isFinite(retrySec) && retrySec > 0) expiresAtMs = Date.now() + retrySec * 1000;
    }
    return {
      expiresAtMs,
      activeOperation,
      dispatchUncertain,
      expired: Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now(),
    };
  };
  const busyMessage = (busy, now = Date.now()) => {
    if (!busy) return '';
    if (!Number.isFinite(busy.expiresAtMs)) return PROFILE_BUSY_FALLBACK;
    const remaining = busy.expiresAtMs - now;
    if (remaining <= 0) return PROFILE_BUSY_EXPIRED;
    const message = busy.dispatchUncertain ? DISPATCH_UNCERTAIN : '该账号当前有进行中的认证操作，';
    return `${message}约 ${formatCountdown(remaining)} 后自动释放可重试。`;
  };
  const statusError = (error) => {
    const text = String(error || '');
    if (text.includes('device_login_unconfigured')) return LOGIN_SETUP;
    if (text.includes('cli_upgrade_required')) return CLI_UPGRADE_REQUIRED;
    if (text.includes('profile_busy')) return PROFILE_BUSY_FALLBACK;
    return error;
  };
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
  function sharedToken(observed) {
    const profiles = observed.map(({ item }) => item);
    const login = profiles[0]?.login?.toLowerCase();
    if (!login || profiles.some((item) => item?.status !== 'authenticated' || item.login?.toLowerCase() !== login)) return null;
    const fingerprints = new Set(profiles.map((item) => item.tokenFingerprint).filter(Boolean));
    if (fingerprints.size > 1) return null;
    profiles.sort((a, b) => (Date.parse(b.checkedAt) || 0) - (Date.parse(a.checkedAt) || 0));
    return {
      tokenExpiresAt: profiles.find((item) => item.tokenExpiresAt)?.tokenExpiresAt,
      lastRefreshedAt: profiles.find((item) => item.lastRefreshedAt)?.lastRefreshedAt,
      tokenFingerprint: fingerprints.values().next().value,
    };
  }
  function appendTokenPills(info, item) {
    const expires = Date.parse(item.tokenExpiresAt);
    if (Number.isFinite(expires)) {
      const minutes = Math.ceil((expires - Date.now()) / 60000);
      const expiry = badge(minutes <= 0 ? '令牌已过期' : minutes < 60 ? `${minutes} 分钟后过期`
        : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟后过期`, minutes > 0);
      expiry.title = displayTime(item.tokenExpiresAt);
      info.append(expiry);
    }
    const refreshed = displayTime(item.lastRefreshedAt);
    if (refreshed) info.append(badge(`刷新于 ${refreshed}`));
    const fp = fingerprint(item.tokenFingerprint);
    if (fp) info.append(badge(fp));
  }
  function appendFailurePills(info, item) {
    const failures = Number.isInteger(item.consecutiveFailures) && item.consecutiveFailures > 0;
    if (item.status === 'authenticated' && !failures) return;
    const failure = labelFor(AUTH_REASONS, item.lastFailureReason
      || (item.lastReason !== 'github_auth_required' && item.lastReason));
    if (failure) info.append(badge(`最近异常：${failure}`));
    const http = httpStatus(item.lastHttpStatus);
    if (http) info.append(badge(http));
    if (failures) info.append(badge(`连续异常 ${item.consecutiveFailures} 次`));
  }
  function appendTimeline(row, item, hostId, openTimelines) {
    if (!Array.isArray(item.recentEvents) || !item.recentEvents.length) return;
    const timeline = node('details', '', 'github-auth-timeline');
    timeline.dataset.profileKey = JSON.stringify([hostId, item.profileId]);
    timeline.open = openTimelines.has(timeline.dataset.profileKey);
    const list = node('ol');
    for (const event of item.recentEvents.slice(-10).reverse()) {
      const name = labelFor(AUTH_EVENTS, event?.event), at = displayTime(event?.ts);
      if (!name || !at) continue;
      const reason = labelFor(AUTH_REASONS, event.reason);
      const entry = node('li');
      const time = node('time', at);
      time.dateTime = event.ts;
      entry.append(time, node('span', [name, labelFor(AUTH_STATES, event.status), reason, httpStatus(event.httpStatus),
        fingerprint(event.tokenFingerprint), event.hostId].filter(Boolean).join(' · ')));
      list.append(entry);
    }
    if (list.childElementCount) {
      timeline.append(node('summary', `状态日志（${list.childElementCount}）`), list);
      row.append(timeline);
    }
  }
  function appendAgents(row, evidence, token, mismatch, openTimelines) {
    const list = node('ul', '', 'github-machine-agents');
    list.setAttribute('role', 'list');
    list.setAttribute('aria-label', 'Agent');
    for (const { member, item } of evidence) {
      const agent = node('li');
      const info = node('div', '', 'auth-item-title');
      const name = member.displayName?.trim() || member.hostId;
      info.append(node('span', name));
      if (name !== member.hostId) info.append(node('small', member.hostId, 'github-machine-agent-id'));
      const signedIn = item?.status === 'authenticated';
      const diverged = mismatch || (signedIn && (!token || (item.tokenExpiresAt && item.tokenExpiresAt !== token.tokenExpiresAt)));
      const state = !member.online ? '离线（历史状态）' : member.githubAuth?.probeTimedOut ? '探测超时'
        : signedIn ? (diverged ? '状态不一致' : '已同步') : item?.status === 'error' ? '探测失败' : '未登录';
      info.append(badge(state, state === '已同步'));
      agent.append(info);
      if (item) {
        if (!member.online || !signedIn || diverged) appendTokenPills(info, item);
        appendFailurePills(info, item);
        appendTimeline(agent, item, member.hostId, openTimelines);
      }
      list.append(agent);
    }
    row.append(list);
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
    groupFor(entry) {
      const id = entry.machineGroupId || this.hostFor(entry)?.machineGroupId;
      return this.machineGroups?.find((group) => group.machineGroupId === id);
    }
    actionHost(entry, action) {
      const group = this.groupFor(entry);
      if (!group) return this.hostFor(entry);
      return this.hostFor({ hostId: action === 'login' ? group.loginHostId : group.representativeHostId });
    }
    settingsKey(host) { return host.machineGroupId ? `machine:${host.machineGroupId}` : host.hostId; }
    machineTooltip(host) {
      return [...new Set([host.machineName, ...host.members.map((member) => this.hostTooltip(member))])].join('\n');
    }
    operationPath(entry) {
      return entry.settings && entry.machineGroupId
        ? `/api/github-auth/machines/${encodeURIComponent(entry.machineGroupId)}`
        : `/api/github-auth/hosts/${encodeURIComponent(entry.hostId)}`;
    }
    ruleOneWarning(entry) {
      return hasCrossMachineLoginRisk(this.oauthSlotSummary, this.actionHost(entry, 'login')) ? RULE_ONE_WARNING : '';
    }
    canDeviceLogin(host) {
      return host?.online === true && (host.githubAuth?.deviceLoginConfigured === true || Boolean(host.deviceLoginClientId)
        || (this.hubDeviceLoginConfigured && host.githubAuth?.supportsRemoteClientId === true));
    }
    loginHint(entry) {
      const selected = this.actionHost(entry, 'login');
      const group = this.groupFor(entry);
      const hosts = (group ? group.hosts.map((member) => this.hostFor(member)) : [this.hostFor(entry)]).filter(Boolean);
      const online = hosts.filter((host) => host.online);
      if (!online.length) return hosts.length ? '宿主离线，恢复在线后可重试。' : '';
      const upgrade = selected?.online ? selected : online.find((host) => host.githubAuth?.cliUpgradeRequired);
      if (upgrade?.githubAuth?.cliUpgradeRequired) {
        const ver = upgrade.githubAuth.cliVersion ? `（当前 ${upgrade.githubAuth.cliVersion}）` : '';
        return `宿主机 GitHub CLI 版本过旧${ver}，${CLI_UPGRADE_HINT}`;
      }
      if (this.canDeviceLogin(selected)) return '';
      if (online.some((host) => this.canDeviceLogin(host))) return LOGIN_UNAVAILABLE;
      return this.hubDeviceLoginConfigured ? WAIT_FOR_UPDATE : LOGIN_SETUP;
    }
    loadCardHosts() {
      if (this.cardHostsPending) return this.cardHostsPending;
      const pending = this.cardHostsPending = this.load();
      void pending.then(() => {
        if (this.cardHostsPending !== pending) return;
        this.cardHostsPending = null;
        this.changed();
      });
      return pending;
    }
    async refreshCardHost(entry) {
      if (!this.isOwner() || entry.active || entry.submitting || entry.refreshing || entry.dismissed) return;
      const generation = this.generation;
      const current = () => generation === this.generation && this.isOwner() && this.entries.get(this.key(entry)) === entry;
      entry.refreshing = true;
      entry.refreshError = '';
      this.changed();
      try {
        if (!this.hostFor(entry)) await this.loadCardHosts();
        if (!current() || entry.dismissed) return;
        const keyFor = (other) => this.settingsKey(this.groupFor(other) || { hostId: other.hostId });
        const key = keyFor(entry);
        const sameProfile = (other) => keyFor(other) === key && other.profileId === entry.profileId;
        const localBusy = [this.pendingSettingsOperation(key), ...this.entries.values()]
          .some((other) => other && other !== entry && sameProfile(other) && (other.active || other.submitting || other.refreshing));
        if (!this.actionHost(entry, 'refresh')?.online) {
          entry.refreshError = '宿主不可用，仅同步已保存的状态。';
        } else if (localBusy || (entry.busy && !entry.busy.expired)) {
          entry.refreshError = PROFILE_BUSY_FALLBACK;
        } else {
          // A host probe updates inventory without replacing the session's persisted evidence.
          const target = { hostId: entry.hostId, profileId: entry.profileId };
          const { operationId, expiresAt } = await this.requestOperation(target, 'refresh');
          const deadline = Math.min(Date.parse(expiresAt), Date.now() + 30000);
          while (current() && !entry.dismissed) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new Error(LABELS.timed_out);
            const state = await this.getOperation(target, operationId, Math.min(12000, remaining));
            if (!current() || entry.dismissed || state.status === 'succeeded') break;
            if (state.status !== 'pending') throw new Error(statusError(state.error) || LABELS[state.status]);
            await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(2000, deadline - Date.now()))));
          }
        }
      } catch (error) {
        if (current()) {
          entry.refreshError = isProfileBusyError(error) ? PROFILE_BUSY_FALLBACK
            : error.data?.error === 'host_offline' ? '宿主离线，仅同步已保存的状态。'
              : `刷新宿主状态失败：${error.message}`;
        }
      } finally {
        if (current()) {
          const loaded = await this.load();
          if (current()) {
            if (loaded === false) entry.refreshError ||= '宿主状态同步失败，请重试。';
            entry.refreshing = false;
            this.changed();
          }
        }
      }
    }
    changed(entry) {
      if (entry?.settings) {
        this.updateHostOperation(this.settingsKey(entry));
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
      const previousEvidenceAt = entry?.evidenceAt || 0;
      if (entry && evidenceAt < previousEvidenceAt) return false;
      const probeTimedOut = payload.probeTimedOut === true;
      const status = probeTimedOut ? 'error' : payload.status;
      const authenticated = status === 'authenticated';
      if (!authenticated && entry?.authRecovered && evidenceAt <= previousEvidenceAt) return false;
      const interacting = entry?.active || entry?.submitting;
      if (interacting && (payload.repo !== entry.repo || (!authenticated && evidenceAt <= previousEvidenceAt))) return false;
      if (interacting && status === 'error') return true;
      if (authenticated && (interacting || entry?.interactiveSuccess)) {
        if (payload.repo === entry.repo) entry.evidenceAt = evidenceAt;
        return true;
      }
      const created = !entry;
      if (!entry) {
        if (this.entries.size >= 128) {
          const removable = [...this.entries].find(([, item]) => !item.active && item.dismissed)
            || [...this.entries].find(([, item]) => !item.active);
          if (!removable) return false;
          this.entries.delete(removable[0]);
        }
        entry = { sessionId, hostId, profileId: payload.profileId };
        this.entries.set(key, entry);
      }
      entry.evidenceAt = evidenceAt;
      entry.displayName = typeof payload.displayName === 'string' ? payload.displayName.slice(0, 80) : this.hostName(hostId);
      if (typeof payload.repo === 'string') entry.repo = payload.repo.slice(0, 140);
      if (status === 'auth_required' && entry.active && !entry.cancelPending) {
        this.endOperation(entry, 'auth_required');
        entry.error = entry.notice = '';
      }
      if (!entry.active && !entry.submitting) {
        entry.probeTimedOut = probeTimedOut;
        if (authenticated) {
          entry.status = 'succeeded';
          entry.login = typeof payload.login === 'string' ? payload.login.slice(0, 39) : '';
          entry.authRecovered = true;
          entry.dismissed = true;
        } else {
          if (status === 'auth_required' && entry.authRecovered) {
            entry.ignored = false;
            entry.authRecovered = false;
          }
          if (status === 'error' && entry.status !== 'error') {
            this.clearBusy(entry);
            entry.error = entry.notice = '';
          }
          entry.status = status;
          entry.login = '';
          entry.interactiveSuccess = false;
          entry.dismissed = Boolean(entry.ignored);
        }
      }
      if (!entry.dismissed && entry.status === 'auth_required') this.loadCardHosts();
      if (!created || !entry.dismissed) this.changed();
      return true;
    }
    restoreSession(session) {
      if (!this.isOwner() || !session || !Array.isArray(session.githubAuthStatuses)) return;
      for (const envelope of session.githubAuthStatuses.slice(0, 16)) {
        if (envelope?.sessionId === session.sessionId && Number.isFinite(Date.parse(envelope.ts))) this.handleEvent(envelope);
      }
      if ([...this.entries.values()].some((entry) => entry.sessionId === session.sessionId && !entry.dismissed && entry.status === 'error')) {
        this.loadCardHosts();
      }
    }
    renderTo(container, sessionId) {
      if (!this.isOwner()) return;
      for (const entry of this.entries.values()) {
        if (entry.sessionId !== sessionId || entry.dismissed) continue;
        const row = node('div', '', 'msg-row assistant mcp-auth-row');
        row.dataset.githubAuthKey = this.key(entry);
        const card = node('section', '', 'mcp-auth-card github-auth-card');
        card.dataset.status = entry.status === 'succeeded' ? 'connected' : entry.active || entry.submitting ? 'connecting'
          : entry.status === 'error' ? 'error' : 'auth_required';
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
          ? `已登录 ${entry.login}` : entry.probeTimedOut ? 'GitHub 状态探测超时'
            : LABELS[entry.status] || LABELS.auth_required, 'mcp-auth-card-title');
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
        const refresh = button('刷新宿主状态', () => this.refreshCardHost(entry));
        refresh.disabled = Boolean(entry.refreshing || entry.submitting);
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
        } else if (entry.status === 'error') {
          card.append(node('p', entry.probeTimedOut ? PROBE_TIMEOUT_HINT : PROBE_ERROR_HINT, 'settings-hint'));
          actions.append(refresh);
        } else if (entry.status !== 'succeeded') {
          const login = button('登录 GitHub', () => this.begin(entry, 'login'), true);
          const host = this.actionHost(entry, 'login');
          login.disabled = refresh.disabled || !this.canDeviceLogin(host);
          const hint = this.loginHint(entry);
          if (hint) card.append(node('p', hint, 'settings-hint'));
          if (entry.busy?.activeOperation && !entry.busy.expired) {
            actions.append(button('取消原操作', () => this.cancelBusy(entry)));
            actions.append(button('恢复查看原操作', () => this.resumeBusy(entry)));
          }
          actions.append(refresh, login);
        }
        if (!entry.active && !entry.submitting) actions.append(button('忽略', () => {
          entry.ignored = true;
          entry.authRecovered = entry.status === 'succeeded';
          entry.dismissed = true;
          entry.interactiveSuccess = false;
          this.changed();
        }));
        card.append(actions);
        if (entry.ruleWarning) card.append(node('p', entry.ruleWarning, 'settings-hint github-oauth-warning'));
        if (entry.notice) card.append(node('p', entry.notice, 'settings-hint'));
        if (entry.refreshError) card.append(node('p', entry.refreshError, 'settings-hint'));
        if (entry.error) card.append(node('p', entry.error, 'mcp-auth-card-error'));
        row.append(card);
        container.append(row);
      }
    }
    clearCode(entry) { delete entry.userCode; delete entry.verificationUri; }
    clearBusyTimer(entry) {
      if (entry?.busyTimer) {
        clearInterval(entry.busyTimer);
        entry.busyTimer = null;
      }
    }
    clearBusy(entry) {
      this.clearBusyTimer(entry);
      if (entry) delete entry.busy;
    }
    updateCardBusyText(entry) {
      const key = this.key(entry);
      for (const row of document.querySelectorAll('.mcp-auth-row[data-github-auth-key]')) {
        if (row.dataset.githubAuthKey !== key) continue;
        const errEl = row.querySelector('.mcp-auth-card-error');
        if (errEl && errEl.textContent !== entry.error) errEl.textContent = entry.error;
      }
    }
    startBusyCountdown(entry) {
      this.clearBusyTimer(entry);
      if (!entry?.busy || !Number.isFinite(entry.busy.expiresAtMs)) return;
      if (entry.busy.expiresAtMs <= Date.now()) {
        entry.busy.expired = true;
        entry.error = PROFILE_BUSY_EXPIRED;
        return;
      }
      const generation = this.generation;
      entry.busyTimer = setInterval(() => {
        if (generation !== this.generation || !this.isOwner() || !entry.busy) {
          this.clearBusyTimer(entry);
          return;
        }
        const now = Date.now();
        const expired = entry.busy.expiresAtMs <= now;
        if (expired) {
          entry.busy.expired = true;
          this.clearBusyTimer(entry);
        }
        const nextText = busyMessage(entry.busy, now);
        if (entry.error === nextText && !expired) return;
        entry.error = nextText;
        if (entry.settings) {
          this.updateHostOperation(this.settingsKey(entry));
          if (entry === this.dialogEntry) this.renderDialog();
        } else if (expired) {
          this.changed(entry);
        } else {
          this.updateCardBusyText(entry);
        }
      }, 1000);
    }
    async cancelBusy(entry) {
      const activeOp = entry?.busy?.activeOperation;
      if (!activeOp || entry.active || entry.submitting || entry.cancelling || !this.isOwner()) return;
      const generation = this.generation;
      this.clearBusy(entry);
      const active = entry.active = { ...activeOp, busyUnlock: true };
      entry.error = entry.notice = '';
      await this.cancel(entry);
      if (generation === this.generation && entry.active === active) void this.poll(entry);
    }
    leaveSession(sessionId) {
      for (const entry of this.entries.values()) {
        if (entry.sessionId !== sessionId || !entry.active?.busyUnlock) continue;
        this.endOperation(entry, 'auth_required');
        entry.error = entry.notice = '';
      }
    }
    resumeBusy(entry, { openDialog = false } = {}) {
      const activeOp = entry?.busy?.activeOperation;
      if (!activeOp || entry.active || entry.submitting || !this.isOwner()) return;
      this.clearBusy(entry);
      entry.active = activeOp;
      entry.status = activeOp.status === 'code_ready' ? 'code_ready' : 'pending';
      entry.error = entry.notice = '';
      this.changed(entry);
      if (openDialog && entry.settings) {
        const key = this.settingsKey(entry);
        const host = this.machineCards?.find((card) => this.settingsKey(card) === key);
        if (host) this.openSettingsDialog(host, this.hostAddButtons?.get(key) || this.root);
      }
      void this.poll(entry);
    }
    endOperation(entry, status) {
      clearTimeout(entry.timer);
      this.clearBusy(entry);
      entry.active = null;
      entry.cancelPending = false;
      entry.cancelling = false;
      entry.status = status;
      entry.finishedAt = Date.now();
      this.clearCode(entry);
    }
    async requestOperation(entry, action) {
      const operation = await this.api(`${this.operationPath(entry)}/${action === 'login' ? 'login' : 'action'}`, {
        method: 'POST', body: JSON.stringify({ profileId: entry.profileId,
          ...(action === 'login' ? {} : { action }),
          ...(action === 'login' && entry.force ? { force: true } : {}),
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}), ...(entry.repo ? { repo: entry.repo } : {}) }),
        timeoutMs: 12000,
      });
      if (!UUID.test(operation.operationId || '') || !Number.isFinite(Date.parse(operation.expiresAt))) throw new Error('无效的登录操作响应');
      return operation;
    }
    async getOperation(entry, operationId, timeoutMs = 12000) {
      const state = await this.api(`/api/github-auth/operations/${encodeURIComponent(operationId)}`, { cache: 'no-store', timeoutMs });
      const group = this.groupFor(entry);
      const sameTarget = state.hostId === entry.hostId || (group && state.machineGroupId === group.machineGroupId)
        || state.hostId === entry.active?.representativeHostId;
      if (state.operationId !== operationId || !sameTarget || state.profileId !== entry.profileId
        || !['pending', 'code_ready', ...TERMINAL].includes(state.status)) throw new Error('无效的登录状态响应');
      return state;
    }
    async begin(entry, action) {
      if (!this.isOwner() || entry.active || entry.submitting || entry.refreshing) return;
      const host = this.actionHost(entry, action);
      if (action === 'login' && !this.canDeviceLogin(host)) return;
      const existingProfile = host?.githubAuth?.profiles?.find((p) => p.profileId === entry.profileId);
      entry.initialProfileStatus = existingProfile?.status || '';
      entry.initialProfileCheckedAt = Date.parse(existingProfile?.checkedAt || host?.githubAuth?.checkedAt || '') || 0;
      const generation = this.generation;
      this.clearBusy(entry);
      entry.lastAction = action;
      entry.submitting = true;
      entry.status = 'pending';
      entry.error = entry.notice = entry.refreshError = '';
      entry.ruleWarning = action === 'login' ? this.ruleOneWarning(entry) : '';
      this.clearCode(entry);
      this.changed(entry);
      try {
        const operation = await this.requestOperation(entry, action);
        if (generation !== this.generation || !this.isOwner()) return;
        entry.active = { operationId: operation.operationId, expiresAt: operation.expiresAt,
          representativeHostId: operation.representativeHostId };
      } catch (error) {
        if (generation === this.generation && this.isOwner()) {
          entry.status = 'failed';
          entry.finishedAt = Date.now();
          const busy = parseProfileBusy(error);
          if (busy) {
            entry.busy = busy;
            entry.error = busyMessage(busy);
            this.startBusyCountdown(entry);
          } else {
            entry.error = statusError(error.message);
          }
        }
      } finally {
        if (generation === this.generation) { entry.submitting = false; this.changed(entry); }
      }
      if (entry.active) await this.poll(entry);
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
        const state = await this.getOperation(entry, active.operationId);
        if (!current()) return;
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
          if (state.status === 'succeeded' && !entry.settings) entry.interactiveSuccess = true;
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
        const result = await this.api(`${this.operationPath(entry)}/operations/${encodeURIComponent(active.operationId)}/cancel`,
          { method: 'POST', body: '{}', timeoutMs: 12000 });
        if (generation !== this.generation || entry.active !== active) return;
        if (result?.cancelDelivered === false) return;
        this.endOperation(entry, 'cancelled');
        entry.error = '';
        entry.notice = !active.busyUnlock ? '' : result?.awaitingHostCompletion
          ? '已发送取消请求，待宿主确认后可重试。' : '已取消原操作，现在可以重试。';
      } catch (error) {
        if (generation === this.generation && entry.active === active) {
          if (active.busyUnlock && error.status === 409 && String(error.message || '').includes('operation_terminal')) {
            this.endOperation(entry, 'cancelled');
            entry.error = '';
            entry.notice = '原操作已结束，现在可以重试。';
          } else {
            entry.error = statusError(error.message);
          }
        }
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
      this.slots = node('div', '', 'github-oauth-slots');
      this.hostList = node('div');
      this.bindingSummary = node('p', '', 'settings-hint');
      this.bindingSummary.tabIndex = -1;
      this.bindingList = node('div');
      const form = node('form', '', 'azure-form github-auth-form auth-binding-form');
      const repo = input(form, '仓库 owner/repo 或 owner/*', 1024);
      const repoHint = node('p', '也支持完整 GitHub 仓库地址（HTTPS 或 SSH）。', 'settings-hint');
      repoHint.id = 'github-binding-repo-hint';
      repo.setAttribute('aria-describedby', repoHint.id);
      const profile = input(form, '绑定 profile', 48, PROFILE.source);
      repo.placeholder = 'https://github.com/owner/repo';
      profile.placeholder = '如 example-owner';
      this.profileOptions = node('datalist');
      this.profileOptions.id = 'github-binding-profile-options';
      profile.setAttribute('list', this.profileOptions.id);
      const actions = node('div', '', 'azure-actions');
      const save = node('button', '添加绑定', 'auth-button');
      save.type = 'submit';
      actions.append(save);
      form.append(this.profileOptions, actions);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const key = window.HubGitRepoInput.normalizeGithub(repo.value, true);
        if (!key) {
          this.panelError.textContent = '请输入 owner/repo、完整 GitHub 仓库地址或 owner/*。';
          return;
        }
        save.disabled = true;
        if (await this.saveBindings({ ...this.bindings, [key]: { profileId: profile.value.trim() } })) form.reset();
        save.disabled = false;
      });
      this.root.append(heading, node('p', '凭据仅保留在宿主机隔离 profile。', 'settings-hint'),
        this.buildOauthForm(), this.panelError, this.slots, this.hostList, node('h4', '仓库 → GitHub profile'),
        node('p', '登录后可在账号旁一键绑定同名个人仓。组织仓或跨账号映射需手动添加，可逐条绑定多个仓库。', 'settings-hint'),
        node('p', '精确规则 owner/repo 优先于通配规则 owner/*。', 'settings-hint'),
        this.bindingSummary, this.bindingList, repoHint, form);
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
        const loaded = await this.load();
        if (generation !== this.generation || !this.isOwner()) return;
        if (loaded !== false) this.panelError.textContent = oauthClientId ? 'Client ID 已保存' : '已清除网页保存的 Client ID';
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
      this.dialogWarning = node('p', '', 'settings-hint github-oauth-warning');
      this.dialogWarning.setAttribute('role', 'status');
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
      this.dialogBusyCancel = button('取消原操作', () => {
        if (this.dialogEntry?.busy?.activeOperation) void this.cancelBusy(this.dialogEntry);
      });
      this.dialogBusyResume = button('恢复查看原操作', () => {
        if (this.dialogEntry?.busy?.activeOperation) this.resumeBusy(this.dialogEntry);
      });
      this.dialogRetry = button('重试', () => {
        const entry = this.dialogEntry;
        if (entry && !entry.active && !entry.submitting) void this.begin(entry, entry.lastAction || 'login');
      }, true);
      this.dialogBusyCancel.hidden = this.dialogBusyResume.hidden = this.dialogRetry.hidden = true;
      const actions = node('div', '', 'azure-actions');
      actions.append(this.dialogCancel, this.dialogBusyCancel, this.dialogBusyResume, this.dialogRetry);
      dialog.append(heading, this.dialogHost, form, this.dialogStatus, this.dialogWarning, this.dialogDevices,
        node('p', '关闭弹窗不会取消进行中的操作；可从同一台机器重新打开。', 'settings-hint'), actions);
      dialog.addEventListener('close', () => {
        if (dialog.open) return;
        this.dialogCode.textContent = '';
        this.dialogLink.removeAttribute('href');
        const trigger = this.dialogTrigger;
        if (this.isOwner() && trigger && (!trigger.isConnected || trigger.disabled)) {
          (this.hostAddButtons.get(this.settingsKey(this.dialogTarget)) || this.root).focus();
        }
      });
      document.body.append(dialog);
    }
    renderDialog() {
      if (!this.dialog?.open || !this.isOwner()) return;
      const entry = this.dialogEntry;
      const hasCode = Boolean(entry?.active && deviceState(entry));
      const hideCancel = Boolean(entry && !entry.active);
      const host = this.actionHost(this.dialogTarget, 'login');
      const hasBusyOp = Boolean(entry && !entry.active && !entry.submitting && entry.busy?.activeOperation && !entry.busy.expired);
      const canRetry = Boolean(entry && !entry.active && !entry.submitting
        && (entry.status === 'cancelled' || entry.status === 'timed_out' || (entry.status === 'failed' && (!entry.busy || entry.busy.expired)))
        && this.actionHost(entry, entry.lastAction || 'login')?.online
        && ((entry.lastAction || 'login') !== 'login' || this.canDeviceLogin(host)));
      if ((!hasCode && this.dialogDevices.contains(document.activeElement))
          || ((hideCancel || entry?.cancelling) && document.activeElement === this.dialogCancel)
          || (!hasBusyOp && (document.activeElement === this.dialogBusyCancel || document.activeElement === this.dialogBusyResume))
          || (!canRetry && document.activeElement === this.dialogRetry)) this.dialogClose.focus();
      this.dialogSubmit.disabled = !this.canDeviceLogin(host);
      const hint = !entry || (entry.lastAction === 'login' && !entry.active && !entry.submitting)
        ? this.loginHint(this.dialogTarget) : '';
      const status = entry ? [LABELS[entry.status], entry.notice, entry.error, hint].filter(Boolean).join(' · ') : hint;
      if (this.dialogStatus.textContent !== (status || '')) this.dialogStatus.textContent = status || '';
      const warning = entry ? entry.ruleWarning : this.ruleOneWarning(this.dialogTarget);
      this.dialogWarning.textContent = warning || '';
      this.dialogWarning.hidden = !warning;
      this.dialogForm.hidden = Boolean(entry);
      this.dialogDevices.hidden = !hasCode;
      this.dialogCode.textContent = hasCode ? entry.userCode : '';
      if (hasCode) this.dialogLink.href = entry.verificationUri;
      else this.dialogLink.removeAttribute('href');
      this.dialogCancel.hidden = hideCancel;
      this.dialogCancel.disabled = Boolean(entry?.cancelling);
      this.dialogBusyCancel.hidden = !hasBusyOp;
      this.dialogBusyResume.hidden = !hasBusyOp;
      this.dialogRetry.hidden = !canRetry;
    }
    openSettingsDialog(host, trigger, profileId, action = 'login', force = false) {
      const previous = this.pendingSettingsOperation(this.settingsKey(host));
      if (!this.isOwner() || (!previous && !host.online) || (profileId && !validProfile(profileId))) return;
      this.dialogTrigger = trigger;
      this.dialogTarget = host;
      this.dialogEntry = previous;
      this.dialogHost.textContent = [host.machineName, previous?.profileId].filter(Boolean).join(' · ');
      this.dialogHost.title = this.machineTooltip(host);
      this.newProfile.value = '';
      this.dialog.showModal();
      this.renderDialog();
      if (this.dialogEntry) this.dialogClose.focus();
      else if (profileId) this.startSettingsOperation(host, profileId, action, force);
      else this.newProfile.focus();
    }
    startSettingsOperation(host, profileId, action, force = false) {
      const currentHost = this.actionHost(host, action);
      if (!this.isOwner() || !this.dialog.open || !validProfile(profileId)) return;
      if (action === 'login' && !this.canDeviceLogin(currentHost)) {
        this.dialogStatus.textContent = this.loginHint(host);
        return;
      }
      if (!currentHost?.online) return;
      const key = this.settingsKey(host);
      this.clearBusy(this.settingsEntries.get(key));
      const entry = this.dialogEntry = { settings: true, hostId: host.hostId, machineGroupId: host.machineGroupId, profileId, force };
      this.dialogHost.textContent = `${host.machineName} · ${profileId}`;
      this.settingsEntries.set(key, entry);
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
      const unlocked = !pending && entry?.status === 'cancelled' && Boolean(entry?.notice);
      const text = failure
        ? [entry.profileId, LABELS[entry.status], entry.error].filter(Boolean).join(' · ')
        : unlocked
          ? [entry.profileId, LABELS[entry.status], entry.notice].filter(Boolean).join(' · ')
          : '';
      if (notice.textContent !== text) notice.textContent = text;
      const busyActions = card.querySelector('.github-host-busy-actions');
      if (busyActions) {
        const activeOp = !pending && entry?.busy?.activeOperation && !entry.busy.expired ? entry.busy.activeOperation : null;
        if (activeOp) {
          if (busyActions.dataset.opId !== activeOp.operationId) {
            busyActions.dataset.opId = activeOp.operationId;
            busyActions.replaceChildren(
              button('取消原操作', () => this.cancelBusy(entry)),
              button('恢复查看原操作', () => this.resumeBusy(entry, { openDialog: true })),
            );
          }
          busyActions.hidden = false;
        } else {
          busyActions.hidden = true;
          delete busyActions.dataset.opId;
          if (busyActions.childElementCount) busyActions.textContent = '';
        }
      }
    }
    reconcileCardHosts() {
      let changed = false;
      for (const entry of this.entries.values()) {
        if (entry.dismissed || entry.active || entry.submitting || !['error', 'auth_required'].includes(entry.status)) continue;
        const profile = this.hostFor(entry)?.githubAuth?.profiles?.find((p) => p.profileId === entry.profileId);
        const checkedAt = Date.parse(profile?.checkedAt);
        if (!Number.isFinite(checkedAt)) continue;
        if (profile.status === 'authenticated' && checkedAt >= entry.evidenceAt - 5000) {
          entry.status = 'succeeded';
          entry.login = profile.login || '';
          entry.authRecovered = entry.dismissed = true;
        } else if (entry.status === 'error' && profile.status === 'auth_required' && checkedAt > entry.evidenceAt) {
          entry.status = 'auth_required';
          entry.authRecovered = false;
        } else continue;
        entry.evidenceAt = Math.max(entry.evidenceAt, checkedAt);
        entry.probeTimedOut = false;
        this.clearBusy(entry);
        entry.error = entry.notice = entry.refreshError = '';
        changed = true;
      }
      return changed;
    }
    async load() {
      if (!this.isOwner()) return;
      const generation = this.generation, sequence = this.loadSequence = (this.loadSequence || 0) + 1;
      const oauthRevision = this.oauthRevision;
      const bindingRevision = this.bindingRevision;
      try {
        const data = await this.api('/api/github-auth/config', { cache: 'no-store', timeoutMs: 12000 });
        if (generation !== this.generation || sequence !== this.loadSequence || !this.isOwner()) return;
        if (bindingRevision === this.bindingRevision) this.bindings = data.bindings || {};
        this.hosts = data.hosts || [];
        this.machineGroups = data.machineGroups || [];
        this.oauthSlotSummary = data.oauthSlotSummary;
        const cardsChanged = this.reconcileCardHosts();
        for (const [key, entry] of this.settingsEntries) {
          if (!entry || entry.active || entry.submitting || entry.busy) continue;
          if (entry.status !== 'failed' && entry.status !== 'timed_out') continue;
          if (this.dialog?.open && entry === this.dialogEntry) continue;
          const host = this.actionHost(entry, entry.lastAction);
          const profile = host?.githubAuth?.profiles?.find((p) => p.profileId === entry.profileId);
          if (profile?.status !== 'authenticated') continue;
          const checkedAt = Date.parse(profile.checkedAt || host.githubAuth?.checkedAt || '');
          const recovered = entry.initialProfileStatus !== 'authenticated'
            || (Number.isFinite(checkedAt) && checkedAt > (entry.initialProfileCheckedAt || 0)
              && checkedAt >= (entry.finishedAt || 0) - 5000);
          if (recovered) this.settingsEntries.delete(key);
        }
        if (oauthRevision === this.oauthRevision) this.applyOauthClient(data);
        if (this.panelBuilt) {
          this.panelError.textContent = '';
          this.renderSlots();
          this.renderHosts();
          this.renderBindings();
          this.renderDialog();
        }
        if (cardsChanged || [...this.entries.values()].some((entry) => !entry.dismissed && !entry.active)) this.changed();
      } catch (error) {
        if (generation !== this.generation || sequence !== this.loadSequence || !this.isOwner()) return;
        if (this.panelError) this.panelError.textContent = error.message;
        else {
          for (const entry of this.entries.values()) if (entry.status === 'succeeded') entry.notice = `状态同步失败：${error.message}`;
        }
        return false;
      }
    }
    async openPanel() {
      if (!this.isOwner()) return;
      this.buildPanel();
      this.root.classList.remove('hidden');
      await this.load();
      this.changed();
    }
    renderSlots() {
      const { clients = [], limit = 10, unknownMachineCount } = this.oauthSlotSummary || {};
      this.slots.replaceChildren();
      for (const { clientId, machineCount, atRisk } of clients) {
        const label = clients.length > 1 ? `${clientId} · ` : '';
        this.slots.append(node('p', `${label}已授权 ${machineCount} / ${limit} 台物理机（估算）· 同机多节点自动共享`, 'settings-hint'));
        if (atRisk) this.slots.append(node('p',
          '接近 GitHub OAuth 的 10 令牌上限。上限按用户、应用和权限范围计算；继续登录可能回收旧令牌。',
          'settings-hint github-oauth-warning'));
      }
      if (unknownMachineCount) this.slots.append(node('p',
        `${unknownMachineCount} 台机器有无法归属到 OAuth 应用的登录，未纳入估算。`, 'settings-hint'));
    }
    renderHosts() {
      const openTimelines = new Set([...this.hostList.querySelectorAll('.github-auth-timeline[open]')]
        .map((timeline) => timeline.dataset.profileKey));
      this.hostList.textContent = '';
      this.hostAddButtons = new Map();
      const byId = new Map((this.hosts || []).map((host) => [host.hostId, host]));
      const grouped = new Set();
      this.machineCards = [];
      for (const group of this.machineGroups || []) {
        const members = group.hosts.map(({ hostId }) => byId.get(hostId)).filter(Boolean);
        if (!members.length) continue;
        members.forEach(({ hostId }) => grouped.add(hostId));
        const rep = byId.get(group.representativeHostId) || members[0];
        const machineName = group.machineName || (members.length > 1 ? `机器组 (${members.length} 个 Agent)`
          : machineLabel(members[0]));
        this.machineCards.push({ ...rep, machineGroupId: group.machineGroupId, members, group,
          machineName, online: members.some((member) => member.online) });
      }
      for (const host of byId.values()) {
        if (!grouped.has(host.hostId)) this.machineCards.push({ ...host, machineGroupId: null, members: [host],
          machineName: machineLabel(host) });
      }
      const profiles = new Set(this.machineCards.flatMap((host) => (host.group?.profiles || host.githubAuth?.profiles || [])
        .map((profile) => profile.profileId).filter(validProfile)));
      const signedInMachines = new Map();
      for (const host of this.machineCards) {
        const accounts = host.group?.profiles || host.githubAuth?.profiles || [];
        const signedIn = new Set(accounts.filter((item) => item.status === (host.group ? 'authorized' : 'authenticated'))
          .map((item) => item.profileId));
        for (const id of signedIn) signedInMachines.set(id, (signedInMachines.get(id) || 0) + 1);
      }
      this.profileOptions.replaceChildren(...[...profiles].sort().map((id) => node('option', id)));
      for (const host of this.machineCards) {
        const key = this.settingsKey(host), loginHost = this.actionHost(host, 'login');
        const actionHost = this.actionHost(host, 'refresh');
        const section = node('section', '', 'azure-host');
        const head = node('header', '', 'auth-host-head');
        const title = node('h5', host.machineName);
        head.title = title.title = this.machineTooltip(host);
        title.id = `github-auth-host-${host.machineGroupId || host.hostId}`;
        section.setAttribute('aria-labelledby', title.id);
        const add = button('+ 添加账号', (event) => this.openSettingsDialog(host, event.currentTarget));
        add.setAttribute('aria-describedby', title.id);
        add.classList.add('auth-host-action');
        if (!host.online) add.dataset.offline = 'true';
        if (!this.canDeviceLogin(loginHost)) add.dataset.loginUnconfigured = 'true';
        this.hostAddButtons.set(key, add);
        const accounts = (host.group?.profiles || host.githubAuth?.profiles || []).filter(({ profileId }) => validProfile(profileId));
        const sameProfileElsewhere = host.group ? [] : accounts.filter((item) => item.status === 'authenticated'
          && signedInMachines.get(item.profileId) > 1)
          .map((item) => item.profileId);
        const relevantMembers = host.online ? host.members.filter((member) => member.online) : host.members;
        const auths = relevantMembers.map((member) => member.githubAuth).filter(Boolean);
        const cliAuth = auths.find((auth) => auth.cliAvailable && !auth.cliUpgradeRequired && !auth.probeTimedOut)
          || actionHost?.githubAuth || auths[0];
        const cli = !cliAuth
          ? '尚无 GitHub CLI 状态。'
          : !cliAuth.cliAvailable
            ? (cliAuth.probeTimedOut ? 'GitHub CLI 状态探测超时' : 'GitHub CLI 不可用')
            : cliAuth.cliUpgradeRequired
              ? `GitHub CLI 版本过旧${cliAuth.cliVersion ? ` (${cliAuth.cliVersion})` : ''}，需升级`
              : cliAuth.probeTimedOut
                ? 'GitHub CLI 可用 · 最近一次探测超时'
                : 'GitHub CLI 可用';
        head.append(title, add, node('p',
          `${host.online ? '在线' : '离线'} · ${host.members.length} 个 Agent · ${cli}`, 'settings-hint'));
        if (sameProfileElsewhere.length) {
          head.append(node('p', `其他节点也登录了同名档位：${sameProfileElsewhere.join('、')}`, 'settings-hint'));
        }
        if (host.group && !accounts.length) {
          head.append(node('p', `Agent：${host.members.map((member) =>
            member.displayName || member.hostId).join('、')}`, 'settings-hint'));
        }
        const hint = this.loginHint(host);
        if (hint) head.append(node('p', hint, 'settings-hint'));
        if (host.online && cliAuth?.probeTimedOut) head.append(node('p', PROBE_TIMEOUT_HINT, 'settings-hint'));
        const notice = node('p', '', 'settings-hint github-host-notice');
        notice.setAttribute('role', 'status');
        const busyActions = node('div', '', 'github-auth-actions github-host-busy-actions');
        busyActions.hidden = true;
        section.append(head, notice, busyActions);
        for (const account of accounts) {
          const evidence = host.members.map((member) => ({ member,
            item: member.githubAuth?.profiles?.find(({ profileId }) => profileId === account.profileId) }));
          const observed = host.online ? evidence.filter(({ member }) => member.online) : evidence;
          const signedIn = observed.find(({ item }) => item?.status === 'authenticated');
          const item = signedIn?.item || observed.find(({ item }) => item)?.item || account;
          const row = node('div', '', 'azure-profile'), actions = node('div', '', 'github-auth-actions');
          const info = node('div', '', 'auth-item-title auth-profile-info');
          const authenticated = host.group ? account.status === 'authorized' : Boolean(signedIn);
          const mismatch = account.status === 'partial_mismatch';
          info.append(node('h6', account.profileId),
            badge(account.status === 'refreshing' ? '操作进行中' : mismatch ? '同机节点状态不一致'
              : authenticated ? ['已登录', item.login].filter(Boolean).join(' ')
              : item.status === 'error'
                ? (host.githubAuth?.cliUpgradeRequired ? '需升级 gh' : host.githubAuth?.probeTimedOut ? '探测超时' : '探测失败')
                : '未登录', authenticated && !mismatch && account.status !== 'refreshing'));
          row.append(info);
          if (mismatch) row.append(node('p', '节点可能仍在同步，建议先刷新，不必重复登录。', 'settings-hint github-oauth-warning'));
          const personal = signedIn?.member.personalBindings?.find(({ profileId, repo }) =>
            profileId === item.profileId && !Object.hasOwn(this.bindings, repo));
          if (authenticated && signedIn?.member.online && personal) {
            const bind = button(`一键绑定 ${personal.repo}`, async () => {
              bind.disabled = true;
              if (await this.writeBindings(`/api/github-auth/hosts/${encodeURIComponent(signedIn.member.hostId)}/personal-binding`, 'POST', personal)) {
                this.bindingSummary.focus();
              }
              bind.disabled = Boolean(this.pendingSettingsOperation(key));
            });
            bind.dataset.profileAction = '';
            actions.append(bind);
          }
          for (const [label, action] of [[authenticated ? '重新登录' : '登录', 'login'], ['刷新', 'refresh'], ['退出登录', 'logout']]) {
            const control = button(label, (event) => {
              if (action !== 'logout' || window.confirm(`确认退出隔离 profile ${item.profileId}？`)) {
                this.openSettingsDialog(host, event.currentTarget, item.profileId, action, action === 'login' && authenticated && !mismatch);
              }
            });
            control.disabled = action === 'login' ? !this.canDeviceLogin(loginHost) : !actionHost?.online;
            if (!control.disabled) control.dataset.profileAction = '';
            actions.append(control);
          }
          row.append(actions);
          const token = host.online && (authenticated || account.status === 'refreshing') ? sharedToken(observed) : null;
          if (token) {
            const pills = node('div', '', 'auth-item-title github-auth-shared-token');
            appendTokenPills(pills, token);
            if (pills.childElementCount) row.append(pills);
          }
          appendAgents(row, evidence, token, mismatch, openTimelines);
          section.append(row);
        }
        this.hostList.append(section);
        this.updateHostOperation(key);
      }
    }
    renderBindings() {
      this.bindingList.textContent = '';
      const bindings = Object.entries(this.bindings);
      this.bindingSummary.textContent = `已保存 ${bindings.length} 条绑定`;
      if (!bindings.length) {
        this.bindingList.append(node('p', '暂无绑定，可一键补全个人仓或在下方添加规则。', 'settings-hint'));
      }
      for (const [repo, binding] of bindings) {
        const row = node('div', '', 'azure-binding');
        row.append(node('span', `${repo} → ${binding.profileId}${binding.personal ? '（同名个人仓）' : ''}`), button('移除', async () => {
          const next = { ...this.bindings }; delete next[repo]; await this.saveBindings(next);
        }));
        this.bindingList.append(row);
      }
    }
    saveBindings(bindings) {
      return this.writeBindings('/api/github-auth/bindings', 'PUT', { bindings });
    }
    async writeBindings(path, method, body) {
      if (!this.isOwner() || this.saving) return false;
      const generation = this.generation;
      this.saving = true;
      try {
        const result = await this.api(path, { method, body: JSON.stringify(body), timeoutMs: 12000 });
        if (generation !== this.generation || !this.isOwner()) return false;
        this.bindingRevision = (this.bindingRevision || 0) + 1;
        this.bindings = result.bindings;
        this.renderHosts();
        this.renderBindings();
        this.panelError.textContent = '绑定已保存';
        return true;
      } catch (error) {
        if (method === 'POST' && error.status === 409 && generation === this.generation) await this.load();
        if (generation === this.generation && this.isOwner()) {
          this.panelError.textContent = BINDING_ERRORS[error.data?.error] || error.message;
        }
        return false;
      } finally { this.saving = false; }
    }
    destroy() {
      this.generation++;
      for (const entry of [...this.entries.values(), ...this.settingsEntries.values()]) {
        clearTimeout(entry.timer);
        this.clearBusy(entry);
        this.clearCode(entry);
      }
      this.entries.clear();
      this.settingsEntries.clear();
      this.dialog?.remove();
      this.dialog = this.dialogEntry = this.dialogTarget = this.dialogTrigger = null;
      this.hostAddButtons?.clear();
      this.bindings = {};
      this.hosts = [];
      this.machineCards = this.machineGroups = [];
      this.oauthSlotSummary = null;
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
