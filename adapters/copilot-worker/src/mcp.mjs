import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { buildCopilotClientOptions, loadCopilotSdk, resolveEffectiveCopilotBin } from './sdkLoader.mjs';
import { http1Fetch } from '../../shared/http1Fetch.mjs';
const IDLE_SESSION_TTL_MS = 10 * 60 * 1000;
const LOOPBACK_RELAY_TIMEOUT_MS = 15_000;

/**
 * Strictly validates a loopback OAuth callback URL to prevent SSRF.
 * Only `http://127.0.0.1:<port>/...` or `http://localhost:<port>/...` with
 * an explicit port (1..65535) and no embedded credentials are allowed.
 * Never echoes the raw URL in error messages so OAuth codes never leak to logs.
 */
export function validateLoopbackCallbackUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: '回调链接无效：必须为非空字符串' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096) {
    return { ok: false, error: '回调链接为空或长度超限' };
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: '回调链接包含非法空白或控制字符' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '回调链接格式无效，请完整复制地址栏中的 http://127.0.0.1:... 链接' };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, error: '仅允许 http:// 本地回环回调链接' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '回调链接不得包含认证凭据' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    return { ok: false, error: '仅允许转发至 127.0.0.1 或 localhost 本地端口' };
  }
  if (!parsed.port || !/^\d{1,5}$/.test(parsed.port)) {
    return { ok: false, error: '回调链接必须包含明确的本地端口号' };
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: '回调链接端口号超出有效范围 (1-65535)' };
  }
  return {
    ok: true,
    url: parsed.toString(),
    host,
    port,
  };
}

const WELL_KNOWN_DISPLAY_NAMES = Object.freeze({
  workiq: 'Work IQ',
  'exp-platform': 'Exp Platform',
  ado: 'Azure DevOps',
  'azure-mcp': 'Azure MCP',
  github: 'GitHub',
  'github-mcp-server': 'GitHub MCP',
  ecs: 'ECS',
  titan: 'Titan',
  'flightreview-analytics': 'FlightReview Analytics',
  'flightreview-management': 'FlightReview Management',
});

export function resolveCopilotSettingsPath({ configDir = '', env = process.env } = {}) {
  if (env && env.COPILOT_SETTINGS_PATH) {
    return path.resolve(env.COPILOT_SETTINGS_PATH);
  }
  const baseDir = configDir
    ? path.resolve(configDir)
    : (env && env.COPILOT_HOME ? path.resolve(env.COPILOT_HOME) : path.join(os.homedir(), '.copilot'));
  return path.join(baseDir, 'settings.json');
}

export function readDisabledMcpServers(settingsPath) {
  const target = settingsPath || resolveCopilotSettingsPath();
  try {
    if (!fs.existsSync(target)) {
      return { disabledMcpServers: [], raw: {}, exists: false, settingsPath: target };
    }
    const text = fs.readFileSync(target, 'utf8');
    const parsed = text.trim() ? JSON.parse(text) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { disabledMcpServers: [], raw: {}, exists: true, settingsPath: target };
    }
    const list = Array.isArray(parsed.disabledMcpServers)
      ? parsed.disabledMcpServers.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    return { disabledMcpServers: [...new Set(list)], raw: parsed, exists: true, settingsPath: target };
  } catch {
    return { disabledMcpServers: [], raw: {}, exists: false, settingsPath: target };
  }
}

export function writeDisabledMcpServer(settingsPath, serverId, enabled) {
  const target = settingsPath || resolveCopilotSettingsPath();
  const id = String(serverId || '').trim();
  if (!id) throw new Error('serverId is required');
  const current = readDisabledMcpServers(target);
  const nextSet = new Set(current.disabledMcpServers);
  if (enabled) {
    nextSet.delete(id);
  } else {
    nextSet.add(id);
  }
  const nextDisabled = [...nextSet].sort((a, b) => a.localeCompare(b));
  const nextObj = { ...current.raw, disabledMcpServers: nextDisabled };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(nextObj, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmpPath, target);
  } catch {
    fs.writeFileSync(target, `${JSON.stringify(nextObj, null, 2)}\n`, 'utf8');
    try { fs.unlinkSync(tmpPath); } catch {}
  }
  return { disabledMcpServers: nextDisabled, settingsPath: target };
}

export function normalizeSdkMcpStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'needs-auth' || s === 'needs_auth' || s === 'auth_required' || s === 'unauthenticated') {
    return 'auth_required';
  }
  if (s === 'pending' || s === 'connecting' || s === 'starting' || s === 'reconnecting') {
    return 'connecting';
  }
  if (s === 'connected' || s === 'ready' || s === 'running') {
    return 'connected';
  }
  if (s === 'disabled' || s === 'stopped' || s === 'not_configured') {
    return 'disabled';
  }
  return 'error';
}

export function formatMcpDisplayName(serverId, explicitDisplayName = '') {
  const explicit = String(explicitDisplayName || '').trim();
  if (explicit) return explicit;
  const id = String(serverId || '').trim();
  if (!id) return 'MCP Server';
  const lower = id.toLowerCase();
  if (WELL_KNOWN_DISPLAY_NAMES[lower]) return WELL_KNOWN_DISPLAY_NAMES[lower];
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function extractMcpAuthErrorFromToolResult(evData) {
  if (!evData || typeof evData !== 'object') return null;
  const toolName = String(evData.toolName || evData.name || '').trim();
  const errObj = evData.error || (evData.result && evData.result.error) || '';
  const errText = stripVTControlCharacters(typeof errObj === 'string'
    ? errObj
    : String((errObj && (errObj.message || errObj.detailedContent || errObj.content)) || (evData.result && evData.result.content) || ''));
  if (!errText) return null;
  const looksLikeAuth = /\b(401|unauthorized|unauthenticated|needs[-_ ]?auth|oauth|token\s+expired|sign[- ]?in\s+required|authentication\s+required|invalid_token)\b/i.test(errText);
  if (!looksLikeAuth) return null;

  const mcpServerName = String(
    evData.mcpServerName
    || evData.serverName
    || (toolName.includes('-') ? toolName.split('-')[0] : ''),
  ).trim();
  if (!mcpServerName) return null;
  return {
    serverId: mcpServerName,
    displayName: formatMcpDisplayName(mcpServerName),
    error: errText.slice(0, 400),
  };
}

export function handleSdkMcpEvent(ev, meta, { onMcpStatus, hubSessionId = '' } = {}) {
  if (!ev || typeof ev !== 'object' || typeof onMcpStatus !== 'function') return false;
  const type = String(ev.type || '');
  const data = (ev.data && typeof ev.data === 'object') ? ev.data : {};
  const authEndpoint = hubSessionId
    ? `/api/sessions/${encodeURIComponent(hubSessionId)}/mcp/oauth/start`
    : '';
  const serverMetaMap = (meta && meta.servers instanceof Map) ? meta.servers : new Map();

  if (type === 'session.mcp_servers_loaded') {
    const servers = Array.isArray(data.servers) ? data.servers : [];
    for (const srv of servers) {
      if (!srv || !srv.name) continue;
      const serverId = String(srv.name).trim();
      const displayName = formatMcpDisplayName(serverId, srv.displayName);
      const status = normalizeSdkMcpStatus(srv.status);
      serverMetaMap.set(serverId, {
        serverId,
        displayName,
        status,
        source: srv.source || '',
        transport: srv.transport || '',
      });
      if (status === 'auth_required' || status === 'error') {
        onMcpStatus({
          serverId,
          displayName,
          status,
          blocking: false,
          ...(authEndpoint ? { authEndpoint } : {}),
          ...(srv.error ? { error: stripVTControlCharacters(String(srv.error)).slice(0, 400) } : {}),
          ...(srv.source ? { source: String(srv.source) } : {}),
          ...(srv.transport ? { transport: String(srv.transport) } : {}),
        });
      }
    }
    return true;
  }

  if (type === 'session.mcp_server_status_changed') {
    const serverId = String(data.serverName || data.name || '').trim();
    if (!serverId) return true;
    const prev = serverMetaMap.get(serverId);
    const displayName = formatMcpDisplayName(serverId, (prev && prev.displayName) || data.displayName);
    const status = normalizeSdkMcpStatus(data.status);
    const wasBlockedOrUnauth = Boolean(prev && (prev.status === 'auth_required' || prev.status === 'error' || prev.status === 'connecting'));
    serverMetaMap.set(serverId, {
      ...(prev || {}),
      serverId,
      displayName,
      status,
    });
    onMcpStatus({
      serverId,
      displayName,
      status,
      blocking: Boolean(prev && prev.blocking),
      ...(status === 'auth_required' && authEndpoint ? { authEndpoint } : {}),
      ...(data.error ? { error: stripVTControlCharacters(String(data.error)).slice(0, 400) } : {}),
      ...(status === 'connected' && wasBlockedOrUnauth ? { retryable: true } : {}),
    });
    return true;
  }

  if (type === 'session.mcp_server_tools_loaded') {
    const serverId = String(data.serverName || '').trim();
    if (!serverId) return true;
    const prev = serverMetaMap.get(serverId);
    const displayName = formatMcpDisplayName(serverId, prev && prev.displayName);
    const wasReconnecting = Boolean(prev && prev.status !== 'connected');
    serverMetaMap.set(serverId, {
      ...(prev || {}),
      serverId,
      displayName,
      status: 'connected',
    });
    if (wasReconnecting) {
      onMcpStatus({
        serverId,
        displayName,
        status: 'connected',
        toolCount: Number(data.toolCount || 0),
        retryable: true,
      });
    }
    return true;
  }

  if (type === 'session.mcp_server_needs_reconnect') {
    const serverId = String(data.serverName || '').trim();
    if (!serverId) return true;
    const prev = serverMetaMap.get(serverId);
    const displayName = formatMcpDisplayName(serverId, prev && prev.displayName);
    serverMetaMap.set(serverId, {
      ...(prev || {}),
      serverId,
      displayName,
      status: 'auth_required',
      blocking: true,
    });
    onMcpStatus({
      serverId,
      displayName,
      status: 'auth_required',
      blocking: true,
      ...(authEndpoint ? { authEndpoint } : {}),
      message: 'Session credentials expired or MCP server needs reconnect.',
    });
    return true;
  }

  if (type === 'mcp.oauth_required') {
    const serverId = String(data.serverName || data.serverId || data.mcpServerName || '').trim();
    if (!serverId) return true;
    const prev = serverMetaMap.get(serverId);
    const displayName = formatMcpDisplayName(serverId, data.displayName || (prev && prev.displayName));
    serverMetaMap.set(serverId, {
      ...(prev || {}),
      serverId,
      displayName,
      status: 'auth_required',
      blocking: true,
    });
    onMcpStatus({
      serverId,
      displayName,
      status: 'auth_required',
      blocking: true,
      ...(data.requestId ? { requestId: String(data.requestId) } : {}),
      ...(data.authorizationUrl ? { authUrl: String(data.authorizationUrl) } : {}),
      ...(authEndpoint ? { authEndpoint } : {}),
      ...(data.reason ? { message: String(data.reason) } : {}),
    });
    return true;
  }

  if (type === 'mcp.oauth_completed' || type === 'mcp.oauth_recovery_completed') {
    const serverId = String(data.serverName || data.serverId || '').trim();
    if (!serverId) return true;
    const prev = serverMetaMap.get(serverId);
    const displayName = formatMcpDisplayName(serverId, prev && prev.displayName);
    const outcome = String(data.outcome || '').toLowerCase();
    const ok = data.success === true || outcome === 'succeeded' || outcome === 'success' || outcome === 'completed' || outcome === 'connected';
    const nextStatus = ok ? 'connected' : 'error';
    serverMetaMap.set(serverId, {
      ...(prev || {}),
      serverId,
      displayName,
      status: nextStatus,
    });
    onMcpStatus({
      serverId,
      displayName,
      status: nextStatus,
      ...(ok ? { retryable: true } : { error: `OAuth ${outcome || 'failed'}` }),
    });
    return true;
  }

  if (type === 'tool.execution_complete' && data.success === false) {
    const detected = extractMcpAuthErrorFromToolResult(data);
    if (detected) {
      serverMetaMap.set(detected.serverId, {
        serverId: detected.serverId,
        displayName: detected.displayName,
        status: 'auth_required',
        blocking: true,
      });
      onMcpStatus({
        serverId: detected.serverId,
        displayName: detected.displayName,
        status: 'auth_required',
        blocking: true,
        ...(authEndpoint ? { authEndpoint } : {}),
        error: detected.error,
      });
      return true;
    }
  }

  return false;
}

export function createMcpController({
  sdkLoader = null,
  copilotBin = 'copilot',
  configDir = '',
  disableBuiltinMcps = false,
  buildCliArgs = () => [],
  sessionMap = new Map(),
  activeSdkSessions = new Map(),
  logger = console,
  env = process.env,
  fetchImpl = http1Fetch,
} = {}) {
  // sessionId -> { client, session, workspaceDir, externalSessionId, unsub, meta, onStatus, timer }
  const idleSessions = new Map();
  // authorizationId -> { sessionId, serverId, displayName, onStatus }
  const pendingCloudOAuth = new Map();

  const settingsPath = resolveCopilotSettingsPath({ configDir, env });

  function resolveActiveSession(sessionId) {
    const exact = activeSdkSessions.get(sessionId);
    if (exact || !sessionId) return exact;
    // Room MCP controls reuse a live role; steering remains strictly participant-qualified.
    for (const [key, session] of activeSdkSessions) {
      if (key.startsWith(`${sessionId}#p:`)) return session;
    }
    return null;
  }

  function touchIdleTimer(sessionId) {
    const entry = idleSessions.get(sessionId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      disposeIdleSession(sessionId).catch(() => {});
    }, IDLE_SESSION_TTL_MS);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  async function disposeIdleSession(sessionId) {
    const entry = idleSessions.get(sessionId);
    if (!entry) return;
    idleSessions.delete(sessionId);
    if (entry.timer) clearTimeout(entry.timer);
    if (typeof entry.unsub === 'function') {
      try { entry.unsub(); } catch {}
    }
    if (entry.client && typeof entry.client.stop === 'function') {
      await entry.client.stop().catch(() => {});
    }
  }

  async function acquireSession({ sessionId, workspaceDir = '', externalSessionId = '', onStatus = null }) {
    const active = resolveActiveSession(sessionId);
    if (active) {
      return { session: active, isActiveTurn: true };
    }

    const existing = idleSessions.get(sessionId);
    if (existing) {
      if (typeof onStatus === 'function') existing.onStatus = onStatus;
      touchIdleTimer(sessionId);
      return { session: existing.session, isActiveTurn: false };
    }

    const mod = sdkLoader ? await sdkLoader({ copilotBin }) : await loadCopilotSdk({ env, logger, copilotBin });
    const CopilotClient = mod.CopilotClient || (mod.default && mod.default.CopilotClient);
    if (!CopilotClient) {
      throw new Error('@github/copilot-sdk does not export CopilotClient');
    }

    const cwd = workspaceDir && fs.existsSync(workspaceDir) ? workspaceDir : os.homedir();
    const cliArgs = buildCliArgs({ disableBuiltinMcps, configDir });
    const client = new CopilotClient(buildCopilotClientOptions(mod, {
      copilotBin,
      cliArgs,
      cwd,
    }));
    await client.start();

    const { disabledMcpServers } = readDisabledMcpServers(settingsPath);
    const isRuntimeBin = /(?:^|[\\/])copilot-runtime(?:\.exe)?$/i.test(resolveEffectiveCopilotBin(mod, { copilotBin, env }));
    const sessionOpts = {
      workingDirectory: cwd,
      ...(isRuntimeBin && configDir ? { configDirectory: configDir } : {}),
      ...(disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
      onPermissionRequest: async () => ({ kind: 'approve-once' }),
    };

    const existingSid = externalSessionId || sessionMap.get(sessionId);
    let session;
    try {
      session = existingSid && typeof client.resumeSession === 'function'
        ? await client.resumeSession(existingSid, sessionOpts)
        : await client.createSession(sessionOpts);
    } catch (err) {
      await client.stop().catch(() => {});
      throw err;
    }

    const meta = { servers: new Map() };
    const entry = {
      client,
      session,
      workspaceDir: cwd,
      externalSessionId: (session && session.sessionId) ? String(session.sessionId) : (existingSid || ''),
      meta,
      onStatus,
      unsub: null,
      timer: null,
    };
    if (typeof session.on === 'function') {
      entry.unsub = session.on((ev) => {
        if (typeof entry.onStatus === 'function') {
          handleSdkMcpEvent(ev, entry.meta, {
            onMcpStatus: entry.onStatus,
            hubSessionId: sessionId,
          });
        }
      });
    }
    idleSessions.set(sessionId, entry);
    touchIdleTimer(sessionId);
    return { session, isActiveTurn: false };
  }

  let lastKnownServers = null;

  async function listMcpServers({ sessionId, workspaceDir = '', externalSessionId = '', passiveOnly = false } = {}) {
    const { disabledMcpServers } = readDisabledMcpServers(settingsPath);
    const disabledSet = new Set(disabledMcpServers);
    try {
      let session = null;
      if (passiveOnly) {
        session = (sessionId && resolveActiveSession(sessionId))
          || (activeSdkSessions.size > 0 ? activeSdkSessions.values().next().value : null)
          || (sessionId && idleSessions.get(sessionId) && idleSessions.get(sessionId).session)
          || (idleSessions.size > 0 ? idleSessions.values().next().value.session : null);
        if (!session) {
          return {
            supported: true,
            servers: Array.isArray(lastKnownServers) ? lastKnownServers : [],
            disabledMcpServers,
            settingsPath,
          };
        }
      } else {
        const acquired = await acquireSession({ sessionId, workspaceDir, externalSessionId });
        session = acquired && acquired.session;
      }
      const rpcMcp = session && session.rpc && session.rpc.mcp;
      if (!rpcMcp || typeof rpcMcp.list !== 'function') {
        return {
          supported: true,
          servers: disabledMcpServers.map((id) => ({
            serverId: id,
            displayName: formatMcpDisplayName(id),
            status: 'disabled',
            enabled: false,
            checkedAt: new Date().toISOString(),
          })),
          disabledMcpServers,
          settingsPath,
        };
      }
      const res = await rpcMcp.list();
      const checkedAt = new Date().toISOString();
      const rawServers = Array.isArray(res && res.servers) ? res.servers : [];
      const seen = new Set();
      const servers = rawServers.map((srv) => {
        const serverId = String(srv.name || '').trim();
        seen.add(serverId);
        const status = normalizeSdkMcpStatus(srv.status);
        const isDisabled = disabledSet.has(serverId) || status === 'disabled';
        return {
          serverId,
          displayName: formatMcpDisplayName(serverId, srv.displayName),
          status: isDisabled ? 'disabled' : status,
          enabled: !isDisabled,
          checkedAt,
          ...(srv.source ? { source: String(srv.source) } : {}),
          ...(srv.url ? { url: String(srv.url) } : {}),
          ...(srv.error ? { error: stripVTControlCharacters(String(srv.error)).slice(0, 400) } : {}),
        };
      });
      for (const id of disabledMcpServers) {
        if (!seen.has(id)) {
          servers.push({
            serverId: id,
            displayName: formatMcpDisplayName(id),
            status: 'disabled',
            enabled: false,
            checkedAt,
          });
        }
      }
      lastKnownServers = servers;
      return {
        supported: true,
        servers,
        disabledMcpServers,
        settingsPath,
      };
    } catch (err) {
      const message = stripVTControlCharacters(String(err && err.message || err));
      logger.warn('[copilot-worker] listMcpServers fallback:', message);
      return {
        supported: true,
        servers: disabledMcpServers.map((id) => ({
          serverId: id,
          displayName: formatMcpDisplayName(id),
          status: 'disabled',
          enabled: false,
        })),
        disabledMcpServers,
        settingsPath,
        note: `读取实时 MCP 状态失败（已显示 settings.json 中的禁用列表）：${message.slice(0, 200)}`,
      };
    }
  }

  async function startMcpOAuth({
    sessionId,
    serverId,
    forceReauth = false,
    callbackMode = 'auto',
    redirectUri = '',
    workspaceDir = '',
    externalSessionId = '',
    onStatus = null,
    onRegisterCloudState = null,
  }) {
    const id = String(serverId || '').trim();
    if (!id) throw new Error('serverId is required');
    const displayName = formatMcpDisplayName(id);
    if (typeof onStatus === 'function') {
      onStatus({ serverId: id, displayName, status: 'connecting' });
    }

    const { session } = await acquireSession({ sessionId, workspaceDir, externalSessionId, onStatus });
    const oauthRpc = session && session.rpc && session.rpc.mcp && session.rpc.mcp.oauth;
    if (!oauthRpc || typeof oauthRpc.login !== 'function') {
      throw new Error('Current Copilot SDK runtime does not expose session.rpc.mcp.oauth.login');
    }

    const baseParams = {
      serverName: id,
      ...(forceReauth ? { forceReauth: true } : {}),
      clientName: 'Web Agent Hub',
      callbackSuccessMessage: `Signed in to ${displayName}. You can close this tab and return to Web Agent Hub.`,
    };

    const configuredRedirect = redirectUri || String((env && env.HUB_MCP_OAUTH_REDIRECT_URI) || '').trim();
    const wantCloudCallback = Boolean(configuredRedirect && callbackMode === 'cloud');

    let res;
    if (wantCloudCallback) {
      try {
        res = await oauthRpc.login({ ...baseParams, redirectUri: configuredRedirect });
      } catch (cloudErr) {
        logger.warn('[copilot-worker] cloud redirectUri rejected, falling back to loopback:', cloudErr && cloudErr.message ? cloudErr.message : cloudErr);
        res = await oauthRpc.login(baseParams);
      }
    } else {
      res = await oauthRpc.login(baseParams);
    }

    const authorizationUrl = String((res && res.authorizationUrl) || '').trim();
    const authorizationId = String((res && res.authorizationId) || '').trim();

    if (authorizationId) {
      pendingCloudOAuth.set(authorizationId, { sessionId, serverId: id, displayName, onStatus });
      if (typeof onRegisterCloudState === 'function') {
        await Promise.resolve(onRegisterCloudState({ authorizationId, serverId: id })).catch(() => {});
      }
    }

    return {
      serverId: id,
      displayName,
      authorizationUrl,
      authorizationId,
      callbackMode: authorizationId ? 'cloud' : 'loopback',
      status: authorizationUrl ? 'connecting' : normalizeSdkMcpStatus(res && res.status),
    };
  }

  async function completeMcpOAuth({
    sessionId,
    authorizationId = '',
    callbackUrl,
    serverId = '',
    error = '',
    errorDescription = '',
    workspaceDir = '',
    externalSessionId = '',
    onStatus = null,
    fetchImpl: callFetchImpl = null,
  }) {
    const authId = String(authorizationId || '').trim();
    const pending = authId ? pendingCloudOAuth.get(authId) : null;
    if (authId) pendingCloudOAuth.delete(authId);
    const targetSessionId = sessionId || (pending && pending.sessionId) || '';
    const id = String(serverId || (pending && pending.serverId) || '').trim();
    const displayName = formatMcpDisplayName(id, pending && pending.displayName);
    const emit = onStatus || (pending && pending.onStatus);

    if (error) {
      if (typeof emit === 'function' && id) {
        emit({ serverId: id, displayName, status: 'error', error: errorDescription || error });
      }
      return { ok: false, error: errorDescription || error };
    }

    // Loopback relay mode (no cloud authorizationId): strictly validate local loopback URL
    // and forward locally on the host without logging the callback URL (contains OAuth code).
    if (!authId) {
      const validation = validateLoopbackCallbackUrl(callbackUrl);
      if (!validation.ok) {
        if (typeof emit === 'function' && id) {
          emit({ serverId: id, displayName, status: 'error', error: validation.error });
        }
        return { ok: false, error: validation.error, mode: 'loopback' };
      }

      const doFetch = callFetchImpl || fetchImpl;
      if (typeof doFetch !== 'function') {
        const errMsg = '当前宿主机运行时不支持本地 fetch 转发';
        if (typeof emit === 'function' && id) {
          emit({ serverId: id, displayName, status: 'error', error: errMsg });
        }
        return { ok: false, error: errMsg, mode: 'loopback' };
      }

      if (typeof emit === 'function' && id) {
        emit({
          serverId: id,
          displayName,
          status: 'connecting',
          message: '正在向宿主机本地回调端口转发 OAuth 凭据…',
        });
      }

      let res;
      try {
        res = await doFetch(validation.url, {
          method: 'GET',
          redirect: 'manual',
          signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(LOOPBACK_RELAY_TIMEOUT_MS)
            : undefined,
        });
      } catch (fetchErr) {
        const errMsg = `宿主机本地回调端口 (${validation.host}:${validation.port}) 转发失败，请确认授权尚未超时后重试`;
        logger.warn('[copilot-worker] loopback OAuth relay failed on port', validation.port, fetchErr && fetchErr.code ? fetchErr.code : '');
        if (typeof emit === 'function' && id) {
          emit({ serverId: id, displayName, status: 'error', error: errMsg });
        }
        return { ok: false, error: errMsg, mode: 'loopback' };
      }

      const statusCode = res && typeof res.status === 'number' ? res.status : 0;
      if (statusCode < 200 || statusCode >= 400) {
        const errMsg = `宿主机本地 OAuth 回调返回异常状态码 (HTTP ${statusCode || 'unknown'})`;
        if (typeof emit === 'function' && id) {
          emit({ serverId: id, displayName, status: 'error', error: errMsg });
        }
        return { ok: false, error: errMsg, mode: 'loopback', status: statusCode };
      }

      if (id) {
        try {
          await reconnectMcpServer({
            sessionId: targetSessionId,
            serverId: id,
            workspaceDir,
            externalSessionId,
            onStatus: emit,
          });
        } catch (reconnectErr) {
          logger.warn('[copilot-worker] loopback OAuth reconnect warning:', reconnectErr && reconnectErr.message ? reconnectErr.message : reconnectErr);
          if (typeof emit === 'function') {
            emit({
              serverId: id,
              displayName,
              status: 'connected',
              retryable: true,
              message: 'OAuth 凭据已提交至宿主机，工具状态正在刷新。',
            });
          }
        }
      }
      return { ok: true, serverId: id, mode: 'loopback', status: statusCode };
    }

    const { session } = await acquireSession({
      sessionId: targetSessionId,
      workspaceDir,
      externalSessionId,
      onStatus: emit,
    });
    const oauthRpc = session && session.rpc && session.rpc.mcp && session.rpc.mcp.oauth;
    if (!oauthRpc || typeof oauthRpc.complete !== 'function') {
      throw new Error('Current Copilot SDK runtime does not expose session.rpc.mcp.oauth.complete');
    }

    await oauthRpc.complete({ authorizationId: authId, callbackUrl });
    if (id) {
      await reconnectMcpServer({
        sessionId: targetSessionId,
        serverId: id,
        workspaceDir,
        externalSessionId,
        onStatus: emit,
      }).catch(() => {});
    }
    return { ok: true, serverId: id, mode: 'cloud' };
  }

  async function reconnectMcpServer({ sessionId, serverId, workspaceDir = '', externalSessionId = '', onStatus = null }) {
    const id = String(serverId || '').trim();
    if (!id) throw new Error('serverId is required');
    const displayName = formatMcpDisplayName(id);
    if (typeof onStatus === 'function') {
      onStatus({ serverId: id, displayName, status: 'connecting' });
    }

    const { session } = await acquireSession({ sessionId, workspaceDir, externalSessionId, onStatus });
    const rpcMcp = session && session.rpc && session.rpc.mcp;
    if (!rpcMcp) {
      throw new Error('Current Copilot SDK runtime does not expose session.rpc.mcp');
    }

    if (typeof rpcMcp.restartServer === 'function') {
      await rpcMcp.restartServer({ serverName: id });
    } else if (typeof rpcMcp.startServer === 'function') {
      await rpcMcp.startServer({ serverName: id });
    } else if (typeof rpcMcp.reload === 'function') {
      await rpcMcp.reload();
    }

    let toolCount;
    if (typeof rpcMcp.listTools === 'function') {
      try {
        const toolsRes = await rpcMcp.listTools({ serverName: id });
        if (toolsRes && Array.isArray(toolsRes.tools)) {
          toolCount = toolsRes.tools.length;
        }
      } catch {
        // best effort
      }
    }

    if (typeof onStatus === 'function') {
      onStatus({
        serverId: id,
        displayName,
        status: 'connected',
        ...(typeof toolCount === 'number' ? { toolCount } : {}),
        retryable: true,
      });
    }
    return { ok: true, serverId: id, displayName, toolCount };
  }

  async function toggleMcpServer({ sessionId, serverId, enabled, workspaceDir = '', externalSessionId = '', onStatus = null }) {
    const id = String(serverId || '').trim();
    if (!id) throw new Error('serverId is required');
    const displayName = formatMcpDisplayName(id);

    // Persist to ~/.copilot/settings.json first so future sessions inherit it
    writeDisabledMcpServer(settingsPath, id, Boolean(enabled));

    // Hot-apply to live session without rebuilding the session
    try {
      const { session } = await acquireSession({ sessionId, workspaceDir, externalSessionId, onStatus });
      const rpcMcp = session && session.rpc && session.rpc.mcp;
      if (rpcMcp) {
        if (enabled && typeof rpcMcp.enable === 'function') {
          await rpcMcp.enable({ serverName: id });
        } else if (!enabled && typeof rpcMcp.disable === 'function') {
          await rpcMcp.disable({ serverName: id });
        }
        if (typeof rpcMcp.reload === 'function') {
          await rpcMcp.reload();
        }
      }
    } catch (err) {
      logger.warn('[copilot-worker] live toggleMcpServer hot-reload warning:', err && err.message ? err.message : err);
    }

    if (typeof onStatus === 'function') {
      onStatus({
        serverId: id,
        displayName,
        status: enabled ? 'connecting' : 'disabled',
      });
    }

    return listMcpServers({ sessionId, workspaceDir, externalSessionId });
  }

  async function disposeAll() {
    const ids = [...idleSessions.keys()];
    await Promise.all(ids.map((sid) => disposeIdleSession(sid)));
  }

  return {
    settingsPath,
    listMcpServers,
    startMcpOAuth,
    completeMcpOAuth,
    reconnectMcpServer,
    toggleMcpServer,
    disposeIdleSession,
    disposeAll,
  };
}
