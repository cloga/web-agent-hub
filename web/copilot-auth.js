(function initCopilotAuth(global) {
  'use strict';

  const ID = /^[a-zA-Z0-9._-]{1,64}$/;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
  const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
  const COPILOT_AUTH_TEXT_RE = /authentication required|not authenticated|no authentication|not signed in|not logged in|please run [`'"]?copilot login|尚未登录认证|unauthorized/i;
  const LABELS = {
    auth_required: '需要登录 Copilot CLI',
    pending: '正在向宿主机请求设备码…',
    code_ready: '等待 GitHub 授权确认',
    succeeded: '已登录 Copilot CLI',
    failed: 'Copilot 登录失败',
    cancelled: '已取消 Copilot 登录',
    timed_out: 'Copilot 登录超时',
  };
  const ERRORS = {
    host_offline: '宿主机离线，请确认宿主机上线后重试',
    host_unavailable: '宿主机不可用',
    unsupported_adapter: '当前节点由 DSH Desktop 管理登录，请在宿主机桌面端重新登录 Copilot',
    adapter_upgrade_required: '当前节点版本尚未启用网页端设备码登录，请在宿主机执行 copilot login --device-code',
    cli_unavailable: '宿主机未找到完整版 copilot CLI，请安装或配置完整版 copilot CLI 后重试',
    host_busy: '该宿主机已有正在进行的 Copilot 登录，请完成或取消后再试',
    code_timeout: '等待宿主机返回设备码超时，请重试',
    timeout: '设备授权已超时，请重新点击登录',
    dispatch_failed: '无法下发登录指令到宿主机，请稍后重试',
    cancel_dispatch_failed: '取消状态已记录，但未能送达宿主机，可稍后重试',
    operation_terminal: '该登录操作已结束',
    login_failed: 'Copilot 登录失败，请重试',
    operation_failed: 'Copilot 登录操作失败，请重试',
  };

  function isCopilotAuthErrorMessage(text) {
    return COPILOT_AUTH_TEXT_RE.test(String(text || ''));
  }

  function isValidVerificationUri(uri) {
    if (typeof uri !== 'string') return false;
    try {
      const parsed = new URL(uri.trim());
      if (parsed.protocol !== 'https:') return false;
      if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return false;
      if (parsed.pathname !== '/login/device') return false;
      return parsed.hostname === 'github.com' || /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(parsed.hostname);
    } catch {
      return false;
    }
  }

  const node = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    return el;
  };
  const button = (text, onClick, primary = false) => {
    const el = node('button', text, primary ? 'btn-primary' : 'btn-secondary');
    el.type = 'button';
    el.addEventListener('click', onClick);
    return el;
  };
  const errorText = (err) => {
    const code = err?.data?.error || err?.code || (typeof err === 'string' ? err : '');
    return ERRORS[code] || (typeof err?.message === 'string' && err.message ? err.message : '操作失败，请重试');
  };
  const deviceReady = (entry) => entry.status === 'code_ready'
    && CODE.test(entry.userCode || '')
    && isValidVerificationUri(entry.verificationUri || '')
    && Date.parse(entry.expiresAt) > Date.now();

  class CopilotAuthController {
    constructor({
      api,
      isOwner,
      onChange,
      getHost,
      refreshHosts,
      hostTooltip,
      canResumeTurn,
      onResumeTurn,
      pollMs = 2000,
    }) {
      this.api = api;
      this.isOwner = isOwner;
      this.onChange = onChange;
      this.getHost = getHost;
      this.refreshHosts = refreshHosts;
      this.hostTooltip = hostTooltip || ((host) => host?.displayName || host?.hostId || '');
      this.canResumeTurn = canResumeTurn || (() => false);
      this.onResumeTurn = onResumeTurn || (() => {});
      this.pollMs = pollMs;
      this.entries = new Map();
      this.dismissedTurns = new Map();
      this.destroyed = false;
    }

    key(sessionId, hostId) {
      return `${sessionId}\0${hostId}`;
    }

    changed() {
      if (!this.destroyed) this.onChange();
    }

    stopTimer(entry) {
      if (entry?.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    }

    endOperation(entry, status) {
      this.stopTimer(entry);
      entry.active = false;
      entry.cancelling = false;
      entry.operationId = '';
      entry.verificationUri = '';
      entry.userCode = '';
      entry.expiresAt = '';
      entry.status = status;
    }

    isDismissed(sessionId, hostId, turnId) {
      if (!turnId) return false;
      return this.dismissedTurns.get(this.key(sessionId, hostId)) === turnId;
    }

    ensureEntry(sessionId, hostId, turnId) {
      if (!ID.test(sessionId || '') || !ID.test(hostId || '')) return null;
      const k = this.key(sessionId, hostId);
      let entry = this.entries.get(k);
      if (!entry) {
        if (this.entries.size >= 64) {
          const removable = [...this.entries].find(([, item]) => !item.active && item.dismissed)
            || [...this.entries].find(([, item]) => !item.active);
          if (!removable) return null;
          this.stopTimer(removable[1]);
          this.entries.delete(removable[0]);
        }
        entry = {
          sessionId,
          hostId,
          turnId: turnId || '',
          status: 'auth_required',
          dismissed: false,
          active: false,
          submitting: false,
          cancelling: false,
          operationId: '',
          verificationUri: '',
          userCode: '',
          expiresAt: '',
          error: '',
          notice: '',
          busy: null,
          timer: null,
        };
        this.entries.set(k, entry);
      } else if (turnId && turnId !== entry.turnId) {
        entry.turnId = turnId;
        if (!entry.active && !entry.submitting) {
          entry.status = 'auth_required';
          entry.error = '';
          entry.notice = '';
          entry.busy = null;
          entry.dismissed = this.isDismissed(sessionId, hostId, turnId);
        }
      }
      return entry;
    }

    observeTurnError({ sessionId, hostId, turnId = '', message = '', authRequired = null }) {
      const isCopilotAuth = authRequired?.kind === 'copilot' || isCopilotAuthErrorMessage(message);
      if (!isCopilotAuth || !ID.test(sessionId || '') || !ID.test(hostId || '')) return false;
      if (this.isDismissed(sessionId, hostId, turnId)) return false;
      const entry = this.ensureEntry(sessionId, hostId, turnId);
      if (!entry) return false;
      if (!entry.active && !entry.submitting) {
        entry.status = 'auth_required';
        entry.dismissed = false;
        entry.error = '';
        entry.notice = '';
      }
      return true;
    }

    syncFromMessages({ sessionId, messages, sessionHostId = '' }) {
      if (!ID.test(sessionId || '') || !Array.isArray(messages)) return;
      let latestAuthFailure = null;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i];
        if (!msg || msg.hidden) continue;
        if (msg.role === 'assistant' && msg.status !== 'failed' && msg.status !== 'interrupted'
          && (String(msg.content || '').trim() || (Array.isArray(msg.attachments) && msg.attachments.length > 0))) {
          break;
        }
        if (msg.role === 'system' && msg.status === 'failed'
          && (msg.authRequired?.kind === 'copilot' || isCopilotAuthErrorMessage(msg.content || ''))) {
          const targetHost = msg.senderHostId || msg.senderId || sessionHostId || '';
          if (ID.test(targetHost) && (!sessionHostId || !msg.senderHostId || msg.senderHostId === sessionHostId)) {
            latestAuthFailure = { hostId: targetHost, turnId: String(msg.turnId || '') };
          }
          break;
        }
      }
      if (!latestAuthFailure) {
        for (const [k, entry] of this.entries) {
          if (entry.sessionId !== sessionId) continue;
          if (!entry.active && !entry.submitting && entry.status !== 'succeeded') {
            this.stopTimer(entry);
            this.entries.delete(k);
          }
        }
        return;
      }
      for (const [k, entry] of this.entries) {
        if (entry.sessionId === sessionId && entry.hostId !== latestAuthFailure.hostId
          && !entry.active && !entry.submitting) {
          this.stopTimer(entry);
          this.entries.delete(k);
        }
      }
      if (this.isDismissed(sessionId, latestAuthFailure.hostId, latestAuthFailure.turnId)) return;
      const entry = this.ensureEntry(sessionId, latestAuthFailure.hostId, latestAuthFailure.turnId);
      if (entry && !entry.active && !entry.submitting && entry.status !== 'succeeded') {
        entry.dismissed = false;
      }
    }

    hasCards(sessionId) {
      return [...this.entries.values()].some((entry) => entry.sessionId === sessionId && !entry.dismissed);
    }

    canDeviceLogin(host) {
      return Boolean(
        host
        && host.online !== false
        && String(host.adapterType || '').toLowerCase() === 'copilot-cli'
        && host.controlPlane?.copilotAuthDeviceLogin === true,
      );
    }

    async begin(entry) {
      if (!this.isOwner() || entry.active || entry.submitting) return;
      entry.submitting = true;
      entry.error = '';
      entry.notice = '';
      entry.busy = null;
      this.changed();
      try {
        const res = await this.api(`/api/copilot-auth/hosts/${encodeURIComponent(entry.hostId)}/login`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: entry.sessionId }),
        });
        if (this.destroyed || this.entries.get(this.key(entry.sessionId, entry.hostId)) !== entry) return;
        entry.operationId = res.operationId;
        entry.expiresAt = res.expiresAt || '';
        entry.status = 'pending';
        entry.active = true;
        entry.submitting = false;
        this.changed();
        this.poll(entry);
      } catch (err) {
        if (this.destroyed) return;
        entry.submitting = false;
        if (err?.data?.error === 'host_busy' && UUID.test(err?.data?.activeOperation?.operationId || '')) {
          entry.busy = err.data;
        }
        entry.status = 'auth_required';
        entry.error = errorText(err);
        this.changed();
      }
    }

    resumeBusy(entry) {
      const op = entry.busy?.activeOperation;
      if (!this.isOwner() || !op || !UUID.test(op.operationId || '') || entry.active || entry.submitting) return;
      entry.operationId = op.operationId;
      entry.expiresAt = op.expiresAt || '';
      entry.status = op.status || 'pending';
      entry.active = true;
      entry.busy = null;
      entry.error = '';
      entry.notice = '';
      this.changed();
      this.poll(entry);
    }

    async cancelBusy(entry) {
      const op = entry.busy?.activeOperation;
      if (!this.isOwner() || !op || !UUID.test(op.operationId || '') || entry.cancelling) return;
      entry.cancelling = true;
      entry.error = '';
      this.changed();
      try {
        await this.api(
          `/api/copilot-auth/hosts/${encodeURIComponent(entry.hostId)}/operations/${encodeURIComponent(op.operationId)}/cancel`,
          { method: 'POST', body: JSON.stringify({}) },
        );
        entry.busy = null;
        entry.notice = '已取消原登录操作，请重新点击登录';
      } catch (err) {
        entry.error = errorText(err);
      } finally {
        entry.cancelling = false;
        this.changed();
      }
    }

    poll(entry) {
      if (this.destroyed || !entry.active || !entry.operationId) return;
      this.stopTimer(entry);
      const opId = entry.operationId;
      entry.timer = setTimeout(async () => {
        if (this.destroyed || !entry.active || entry.operationId !== opId) return;
        try {
          const state = await this.api(`/api/copilot-auth/operations/${encodeURIComponent(opId)}`);
          if (this.destroyed || !entry.active || entry.operationId !== opId) return;
          if (!state || typeof state !== 'object') {
            this.poll(entry);
            return;
          }
          entry.status = state.status || entry.status;
          if (state.status === 'code_ready') {
            entry.verificationUri = isValidVerificationUri(state.verificationUri) ? state.verificationUri : '';
            entry.userCode = CODE.test(state.userCode || '') ? state.userCode : '';
            entry.expiresAt = state.expiresAt || entry.expiresAt;
            entry.error = '';
            this.changed();
            this.poll(entry);
            return;
          }
          if (TERMINAL.has(state.status)) {
            this.endOperation(entry, state.status);
            if (state.status === 'succeeded') {
              entry.error = '';
              entry.notice = '';
              Promise.resolve(this.refreshHosts?.()).catch(() => {});
            } else if (state.status === 'cancelled') {
              entry.error = '';
              entry.notice = '已取消登录';
            } else {
              entry.error = errorText(state.error || state.status);
            }
            this.changed();
            return;
          }
          this.changed();
          this.poll(entry);
        } catch (err) {
          if (this.destroyed || !entry.active || entry.operationId !== opId) return;
          if (err?.status === 404) {
            this.endOperation(entry, 'failed');
            entry.error = '登录操作已过期，请重新点击登录';
            this.changed();
            return;
          }
          this.poll(entry);
        }
      }, this.pollMs);
    }

    async cancel(entry) {
      if (!this.isOwner() || !entry.active || !entry.operationId || entry.cancelling) return;
      entry.cancelling = true;
      entry.error = '';
      this.changed();
      const opId = entry.operationId;
      try {
        await this.api(
          `/api/copilot-auth/hosts/${encodeURIComponent(entry.hostId)}/operations/${encodeURIComponent(opId)}/cancel`,
          { method: 'POST', body: JSON.stringify({}) },
        );
        if (entry.operationId === opId) {
          this.endOperation(entry, 'cancelled');
          entry.notice = '已取消登录';
        }
      } catch (err) {
        entry.cancelling = false;
        entry.error = errorText(err);
      }
      this.changed();
    }

    dismiss(entry) {
      this.stopTimer(entry);
      entry.active = false;
      entry.dismissed = true;
      if (entry.turnId) {
        this.dismissedTurns.set(this.key(entry.sessionId, entry.hostId), entry.turnId);
        if (this.dismissedTurns.size > 128) {
          this.dismissedTurns.delete(this.dismissedTurns.keys().next().value);
        }
      }
      this.changed();
    }

    renderTo(container, sessionId) {
      for (const entry of this.entries.values()) {
        if (entry.sessionId !== sessionId || entry.dismissed) continue;
        const host = this.getHost?.(entry.hostId) || null;
        const displayName = host?.displayName || entry.hostId;
        const adapterType = String(host?.adapterType || '').toLowerCase();
        const isDsh = adapterType === 'dsh';
        const isOffline = host ? host.online === false : false;
        const canLogin = this.isOwner() && this.canDeviceLogin(host);

        const row = node('div', '', 'msg-row assistant mcp-auth-row');
        row.dataset.copilotAuthKey = this.key(entry.sessionId, entry.hostId);
        const card = node('section', '', 'mcp-auth-card github-auth-card copilot-auth-card');
        card.dataset.status = entry.status === 'succeeded'
          ? 'connected'
          : (entry.active || entry.submitting ? 'connecting' : 'auth_required');
        card.setAttribute('aria-label', `Copilot CLI ${displayName}`);

        const head = node('div', '', 'mcp-auth-card-head');
        const identity = node('div', '', 'mcp-auth-card-identity');
        const icon = node('span', '', 'mcp-auth-card-icon');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.8');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M12 3l7 4v5c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V7l7-4zm-2 9.5 1.5 1.5L15 10.5');
        svg.append(path);
        icon.append(svg);

        const meta = node('div', '', 'mcp-auth-card-text');
        const titleText = !this.isOwner()
          ? '当前节点 Copilot 登录已失效'
          : isDsh && entry.status !== 'succeeded'
            ? '需要在 DSH Desktop 中重新登录'
            : isOffline && !entry.active && entry.status !== 'succeeded'
              ? '宿主机离线，暂无法登录 Copilot'
              : (LABELS[entry.status] || LABELS.auth_required);
        const title = node('div', titleText, 'mcp-auth-card-title');
        title.setAttribute('role', 'status');
        title.setAttribute('aria-live', 'polite');

        const subtitleText = entry.status === 'succeeded'
          ? `${displayName} · 认证已生效，可直接继续对话`
          : entry.status === 'code_ready'
            ? `${displayName} · 在 GitHub 设备授权页输入下方代码并确认`
            : isDsh
              ? `${displayName} · DSH 节点由宿主机桌面端管理登录`
              : `${displayName} · Copilot 引擎登录已失效`;
        const subtitle = node('p', subtitleText, 'mcp-auth-card-subtitle');
        subtitle.title = this.hostTooltip(host || { hostId: entry.hostId, displayName });
        meta.append(title, subtitle);
        identity.append(icon, meta);
        head.append(identity);
        card.append(head);

        const actions = node('div', '', 'mcp-auth-card-actions github-auth-actions');
        if (deviceReady(entry) && entry.active) {
          card.append(node('code', entry.userCode, 'github-device-code'));
          actions.append(button('复制代码', async () => {
            try {
              await navigator.clipboard.writeText(entry.userCode);
              entry.notice = '代码已复制';
            } catch {
              entry.notice = '复制失败，请手动选择代码';
            }
            if (this.entries.get(this.key(entry.sessionId, entry.hostId)) === entry) this.changed();
          }));
          const link = node('a', '前往 GitHub 授权 ↗', 'btn-primary');
          link.href = entry.verificationUri;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          actions.append(link);
        }

        if (!this.isOwner()) {
          card.append(node('p', '请联系管理员（Owner）重新登录该宿主机后再继续对话。', 'settings-hint'));
        } else if (entry.active) {
          const cancelBtn = button('取消', () => this.cancel(entry));
          cancelBtn.disabled = Boolean(entry.cancelling);
          actions.append(cancelBtn);
        } else if (entry.status === 'succeeded') {
          if (entry.turnId && this.canResumeTurn(entry.sessionId, entry.turnId)) {
            actions.append(button('继续刚才那条', () => {
              const turnId = entry.turnId;
              this.dismiss(entry);
              this.onResumeTurn(entry.sessionId, turnId);
            }, true));
          }
          actions.append(button('关闭', () => this.dismiss(entry)));
        } else {
          if (isDsh) {
            card.append(node('p', '请在宿主机打开 DSH Desktop 完成 Copilot 账号登录后再重试。', 'settings-hint'));
          } else if (isOffline) {
            card.append(node('p', '宿主机当前离线，请恢复在线后点击刷新再发起登录。', 'settings-hint'));
          } else if (host && !canLogin) {
            card.append(node('p', '当前节点尚未启用网页端设备码登录，请在宿主机终端执行：copilot login --device-code', 'settings-hint'));
            actions.append(button('复制登录命令', async () => {
              try {
                await navigator.clipboard.writeText('copilot login --device-code');
                entry.notice = '登录命令已复制';
              } catch {
                entry.notice = '复制失败，请手动执行 copilot login --device-code';
              }
              if (this.entries.get(this.key(entry.sessionId, entry.hostId)) === entry) this.changed();
            }));
          }
          if (entry.busy?.activeOperation) {
            actions.append(button('取消原操作', () => this.cancelBusy(entry)));
            actions.append(button('恢复查看原操作', () => this.resumeBusy(entry)));
          }
          actions.append(button('刷新宿主状态', () => {
            Promise.resolve(this.refreshHosts?.()).then(() => this.changed()).catch(() => {});
          }));
          if (canLogin) {
            const label = ['failed', 'timed_out', 'cancelled'].includes(entry.status) ? '重试登录 Copilot' : '登录 Copilot';
            const loginBtn = button(label, () => this.begin(entry), true);
            loginBtn.disabled = Boolean(entry.submitting);
            actions.append(loginBtn);
          }
        }

        if (!entry.active && !entry.submitting && entry.status !== 'succeeded') {
          actions.append(button('忽略', () => this.dismiss(entry)));
        }
        if (entry.notice) card.append(node('p', entry.notice, 'settings-hint'));
        if (entry.error) {
          const errEl = node('p', entry.error, 'mcp-auth-card-error');
          errEl.setAttribute('role', 'alert');
          card.append(errEl);
        }
        card.append(actions);
        row.append(card);
        container.append(row);
      }
    }

    destroy() {
      this.destroyed = true;
      for (const entry of this.entries.values()) this.stopTimer(entry);
      this.entries.clear();
      this.dismissedTurns.clear();
    }
  }

  global.CopilotAuthController = CopilotAuthController;
  global.isCopilotAuthErrorMessage = isCopilotAuthErrorMessage;
})(window);
