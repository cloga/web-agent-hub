import { stripVTControlCharacters } from 'node:util';

export const mcpBridgeMethods = {
  _recordMcpStatusCache(statusPayload) {
    if (!statusPayload || typeof statusPayload !== 'object') return;
    const serverId = String(statusPayload.serverId || statusPayload.id || '').trim().toLowerCase();
    if (!serverId) return;
    const status = String(statusPayload.status || 'unknown').trim().toLowerCase();
    this._mcpServerCache.set(serverId, {
      serverId,
      displayName: String(statusPayload.displayName || serverId).trim().slice(0, 60),
      status,
      authenticated: status === 'connected',
      checkedAt: new Date().toISOString(),
      ...(statusPayload.error ? { error: stripVTControlCharacters(String(statusPayload.error)).slice(0, 160) } : {}),
    });
  },

  emitMcpStatus(sessionId, turnId, statusPayload = {}) {
    if (!sessionId || !statusPayload || typeof statusPayload !== 'object') return;
    const serverId = String(statusPayload.serverId || statusPayload.serverName || '').trim().slice(0, 120);
    if (!serverId) return;
    const status = String(statusPayload.status || 'error').trim().toLowerCase();
    const payload = {
      serverId,
      displayName: String(statusPayload.displayName || serverId).trim().slice(0, 160),
      status,
      hostId: this.hostId,
      ...(statusPayload.authUrl ? { authUrl: String(statusPayload.authUrl).slice(0, 4096) } : {}),
      ...(statusPayload.authEndpoint ? { authEndpoint: String(statusPayload.authEndpoint).slice(0, 512) } : {}),
      ...(statusPayload.error ? { error: String(statusPayload.error).slice(0, 600) } : {}),
      ...(typeof statusPayload.blocking === 'boolean' ? { blocking: statusPayload.blocking } : {}),
      ...(statusPayload.requestId ? { requestId: String(statusPayload.requestId).slice(0, 128) } : {}),
      ...(statusPayload.authorizationId ? { authorizationId: String(statusPayload.authorizationId).slice(0, 256) } : {}),
      ...(statusPayload.source ? { source: String(statusPayload.source).slice(0, 64) } : {}),
      ...(statusPayload.transport ? { transport: String(statusPayload.transport).slice(0, 64) } : {}),
      ...(typeof statusPayload.toolCount === 'number' ? { toolCount: statusPayload.toolCount } : {}),
      ...(typeof statusPayload.retryable === 'boolean' ? { retryable: statusPayload.retryable } : {}),
      ...(statusPayload.message ? { message: String(statusPayload.message).slice(0, 400) } : {}),
    };
    this._recordMcpStatusCache(payload);
    this.publishToSession(sessionId, 'mcp.status', turnId || '', payload);
  },

  async registerCloudOAuthState(sessionId, { authorizationId, serverId }) {
    if (!sessionId || !authorizationId || !serverId || !this.hubUrl) return false;
    try {
      const res = await this._fetchWithTimeout(
        `${this.hubUrl}/api/sessions/${encodeURIComponent(sessionId)}/mcp/oauth/register`,
        {
          method: 'POST',
          headers: this._authHeaders(),
          body: JSON.stringify({ authorizationId, serverId }),
        },
        this.httpTimeoutMs,
      );
      return Boolean(!res || res.ok !== false);
    } catch (err) {
      this.logger.warn('[web-agent-hub] registerCloudOAuthState failed:', err && err.message ? err.message : err);
      return false;
    }
  },

  async _handleMcpList(env) {
    const { sessionId, payload = {} } = env || {};
    if (!sessionId) return;
    const requestId = String(payload.requestId || '');
    if (!this.runner || typeof this.runner.listMcpServers !== 'function') {
      this.publishToSession(sessionId, 'mcp.servers', '', {
        requestId,
        hostId: this.hostId,
        supported: false,
        servers: [],
        disabledMcpServers: [],
        note: '当前宿主机适配器不支持在线读取 MCP 列表。',
      });
      return;
    }
    try {
      const result = await this.runner.listMcpServers({
        sessionId,
        workspaceDir: String(payload.workspacePath || '').trim(),
        externalSessionId: String(payload.externalSessionId || '').trim(),
      });
      this.publishToSession(sessionId, 'mcp.servers', '', {
        requestId,
        hostId: this.hostId,
        supported: result && result.supported !== false,
        servers: Array.isArray(result && result.servers) ? result.servers : [],
        disabledMcpServers: Array.isArray(result && result.disabledMcpServers) ? result.disabledMcpServers : [],
        ...(result && result.settingsPath ? { settingsPath: String(result.settingsPath) } : {}),
        ...(result && result.note ? { note: String(result.note).slice(0, 400) } : {}),
      });
    } catch (err) {
      this.publishToSession(sessionId, 'mcp.servers', '', {
        requestId,
        hostId: this.hostId,
        supported: false,
        servers: [],
        disabledMcpServers: [],
        error: err && err.message ? String(err.message).slice(0, 400) : '读取 MCP 列表失败',
      });
    }
  },

  async _handleMcpOAuthStart(env) {
    const { sessionId, payload = {} } = env || {};
    if (!sessionId) return;
    const requestId = String(payload.requestId || '');
    const serverId = String(payload.serverId || '').trim();
    if (!serverId) return;
    if (!this.runner || typeof this.runner.startMcpOAuth !== 'function') {
      this.emitMcpStatus(sessionId, '', {
        requestId,
        serverId,
        displayName: serverId,
        status: 'error',
        error: '当前宿主机适配器不支持在线发起 MCP OAuth 登录。',
      });
      return;
    }
    const onStatus = (st) => this.emitMcpStatus(sessionId, '', { requestId, ...st });
    try {
      const res = await this.runner.startMcpOAuth({
        sessionId,
        serverId,
        forceReauth: Boolean(payload.forceReauth),
        callbackMode: String(payload.callbackMode || 'auto'),
        redirectUri: String(payload.redirectUri || ''),
        workspaceDir: String(payload.workspacePath || '').trim(),
        externalSessionId: String(payload.externalSessionId || '').trim(),
        onStatus,
        onRegisterCloudState: (info) => this.registerCloudOAuthState(sessionId, info),
      });
      if (res && res.authorizationUrl) {
        this.emitMcpStatus(sessionId, '', {
          requestId,
          serverId,
          displayName: String(res.displayName || serverId),
          status: 'connecting',
          authUrl: res.authorizationUrl,
          callbackMode: String(res.callbackMode || (res.authorizationId ? 'cloud' : 'loopback')),
          ...(res.authorizationId ? { authorizationId: res.authorizationId } : {}),
          blocking: Boolean(payload.blocking),
        });
      } else if (res && res.status === 'connected') {
        this.emitMcpStatus(sessionId, '', {
          requestId,
          serverId,
          displayName: String(res.displayName || serverId),
          status: 'connected',
          retryable: true,
        });
      }
    } catch (err) {
      this.emitMcpStatus(sessionId, '', {
        requestId,
        serverId,
        displayName: serverId,
        status: 'error',
        error: err && err.message ? String(err.message).slice(0, 500) : '发起 OAuth 授权失败',
      });
    }
  },

  async _handleMcpOAuthCallback(env) {
    const { sessionId, payload = {} } = env || {};
    const authorizationId = String(payload.authorizationId || '').trim();
    const callbackUrl = String(payload.callbackUrl || '').trim();
    const serverId = String(payload.serverId || '').trim();
    if (!callbackUrl) return;
    if (!authorizationId && !serverId) return;
    if (!this.runner || typeof this.runner.completeMcpOAuth !== 'function') {
      if (sessionId && serverId) {
        this.emitMcpStatus(sessionId, '', {
          serverId,
          displayName: serverId,
          status: 'error',
          error: '当前宿主机适配器不支持完成 OAuth 回调。',
        });
      }
      return;
    }
    const onStatus = (st) => {
      if (sessionId) this.emitMcpStatus(sessionId, '', st);
    };
    try {
      await this.runner.completeMcpOAuth({
        sessionId,
        authorizationId,
        callbackUrl,
        serverId,
        workspaceDir: String(payload.workspacePath || '').trim(),
        externalSessionId: String(payload.externalSessionId || '').trim(),
        error: payload.error ? String(payload.error) : '',
        errorDescription: payload.errorDescription ? String(payload.errorDescription) : '',
        onStatus,
      });
    } catch (err) {
      if (sessionId && serverId) {
        this.emitMcpStatus(sessionId, '', {
          serverId,
          displayName: serverId,
          status: 'error',
          error: err && err.message ? String(err.message).slice(0, 500) : '完成 OAuth 回调失败',
        });
      }
    }
  },

  async _handleMcpReconnect(env) {
    const { sessionId, payload = {} } = env || {};
    if (!sessionId) return;
    const requestId = String(payload.requestId || '');
    const serverId = String(payload.serverId || '').trim();
    if (!serverId) return;
    if (!this.runner || typeof this.runner.reconnectMcpServer !== 'function') {
      this.emitMcpStatus(sessionId, '', {
        requestId,
        serverId,
        displayName: serverId,
        status: 'error',
        error: '当前宿主机适配器不支持热重连 MCP Server。',
      });
      return;
    }
    const onStatus = (st) => this.emitMcpStatus(sessionId, '', { requestId, ...st });
    try {
      await this.runner.reconnectMcpServer({
        sessionId,
        serverId,
        workspaceDir: String(payload.workspacePath || '').trim(),
        externalSessionId: String(payload.externalSessionId || '').trim(),
        onStatus,
      });
    } catch (err) {
      this.emitMcpStatus(sessionId, '', {
        requestId,
        serverId,
        displayName: serverId,
        status: 'error',
        error: err && err.message ? String(err.message).slice(0, 500) : 'MCP 热重连失败',
      });
    }
  },

  async _handleMcpToggle(env) {
    const { sessionId, payload = {} } = env || {};
    if (!sessionId) return;
    const requestId = String(payload.requestId || '');
    const serverId = String(payload.serverId || '').trim();
    if (!serverId || typeof payload.enabled !== 'boolean') return;
    if (!this.runner || typeof this.runner.toggleMcpServer !== 'function') {
      this.publishToSession(sessionId, 'mcp.servers', '', {
        requestId,
        hostId: this.hostId,
        supported: false,
        servers: [],
        disabledMcpServers: [],
        error: '当前宿主机适配器不支持在线切换 MCP 开关。',
      });
      return;
    }
    const onStatus = (st) => this.emitMcpStatus(sessionId, '', { requestId, ...st });
    try {
      const result = await this.runner.toggleMcpServer({
        sessionId,
        serverId,
        enabled: payload.enabled,
        workspaceDir: String(payload.workspacePath || '').trim(),
        externalSessionId: String(payload.externalSessionId || '').trim(),
        onStatus,
      });
      this.publishToSession(sessionId, 'mcp.servers', '', {
        requestId,
        hostId: this.hostId,
        supported: true,
        servers: Array.isArray(result && result.servers) ? result.servers : [],
        disabledMcpServers: Array.isArray(result && result.disabledMcpServers) ? result.disabledMcpServers : [],
        ...(result && result.settingsPath ? { settingsPath: String(result.settingsPath) } : {}),
        ...(result && result.note ? { note: String(result.note).slice(0, 400) } : {}),
      });
    } catch (err) {
      this.publishToSession(sessionId, 'mcp.servers', '', {
        requestId,
        hostId: this.hostId,
        supported: true,
        servers: [],
        disabledMcpServers: [],
        error: err && err.message ? String(err.message).slice(0, 400) : '切换 MCP 开关失败',
      });
    }
  },
};
