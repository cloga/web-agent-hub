'use strict';

const crypto = require('node:crypto');
const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
} = require('../lib/auth');
const {
  EVENT_TYPES,
  buildEnvelope,
  hostGroup,
  sanitizeId,
  sessionGroup,
} = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { sendToGroup } = require('../lib/webPubSub');
const { resolveCommandTarget } = require('./pubsub');

const PENDING_OAUTH_TTL_MS = 15 * 60 * 1000;
const MAX_PENDING_OAUTH_STATES = 500;
const pendingOAuthStates = new Map();

function prunePendingOAuthStates(now = Date.now()) {
  for (const [key, entry] of pendingOAuthStates.entries()) {
    if (!entry || entry.expiresAt <= now) {
      pendingOAuthStates.delete(key);
    }
  }
  while (pendingOAuthStates.size > MAX_PENDING_OAUTH_STATES) {
    const oldestKey = pendingOAuthStates.keys().next().value;
    if (!oldestKey) break;
    pendingOAuthStates.delete(oldestKey);
  }
}

function registerPendingOAuthState({ authorizationId, hostId, sessionId, serverId, ttlMs = PENDING_OAUTH_TTL_MS }) {
  const id = String(authorizationId || '').trim().slice(0, 256);
  const hId = sanitizeId(hostId);
  const sId = sanitizeId(sessionId);
  const srvId = String(serverId || '').trim().slice(0, 120);
  if (!id || !hId || !sId) return null;
  const now = Date.now();
  prunePendingOAuthStates(now);
  const entry = {
    authorizationId: id,
    hostId: hId,
    sessionId: sId,
    serverId: srvId,
    createdAt: now,
    expiresAt: now + Math.max(60_000, Math.min(Number(ttlMs) || PENDING_OAUTH_TTL_MS, 30 * 60 * 1000)),
  };
  pendingOAuthStates.set(id, entry);
  return entry;
}

function consumePendingOAuthState(authorizationId) {
  const id = String(authorizationId || '').trim();
  if (!id) return null;
  const now = Date.now();
  prunePendingOAuthStates(now);
  const entry = pendingOAuthStates.get(id);
  if (!entry || entry.expiresAt <= now) {
    pendingOAuthStates.delete(id);
    return null;
  }
  pendingOAuthStates.delete(id);
  return entry;
}

function resolvePublicOrigin(request) {
  const envOrigin = String(process.env.HUB_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (envOrigin && /^https?:\/\//i.test(envOrigin)) return envOrigin;
  try {
    const fwdProto = request && request.headers && typeof request.headers.get === 'function'
      ? String(request.headers.get('x-forwarded-proto') || '').split(',')[0].trim()
      : '';
    const fwdHost = request && request.headers && typeof request.headers.get === 'function'
      ? String(request.headers.get('x-forwarded-host') || request.headers.get('host') || '').split(',')[0].trim()
      : '';
    if (fwdHost) {
      const proto = fwdProto || (fwdHost.startsWith('localhost') || fwdHost.startsWith('127.0.0.1') ? 'http' : 'https');
      return `${proto}://${fwdHost}`;
    }
    if (request && request.url) {
      const parsed = new URL(request.url);
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch {
    // ignore
  }
  return 'http://localhost:7071';
}

function escapeHtml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderOAuthCallbackHtml({ ok, title, message }) {
  const safeTitle = escapeHtml(title || (ok ? 'Sign-in complete' : 'Sign-in failed'));
  const safeMessage = escapeHtml(message || '');
  const accent = ok ? '#10b981' : '#ef4444';
  const badge = ok ? 'Connected' : 'Error';
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${safeTitle} · Web Agent Hub</title>`,
    '</head>',
    '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d1117;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;padding:24px;box-sizing:border-box;">',
    '  <main style="max-width:420px;width:100%;background:#161b22;border:1px solid #30363d;border-radius:14px;padding:24px;box-shadow:0 12px 32px rgba(0,0,0,0.4);">',
    `    <div style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;color:#fff;background:${accent};margin-bottom:12px;">${badge}</div>`,
    `    <h1 style="margin:0 0 8px;font-size:18px;line-height:1.35;">${safeTitle}</h1>`,
    `    <p style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#9da7b3;">${safeMessage}</p>`,
    '    <p style="margin:0;font-size:12px;color:#7d8590;">You can safely close this tab and return to Web Agent Hub.</p>',
    '  </main>',
    '</body>',
    '</html>',
  ].join('\n');
}

async function handleMcpOAuthStart(request) {
  const member = await authenticateMemberRequest(request);
  if (!member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }

  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) {
    return { status: 400, jsonBody: { error: 'Invalid sessionId' } };
  }

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) {
    return { status: 404, jsonBody: { error: 'Session not found' } };
  }
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const serverId = String(body.serverId || '').trim().slice(0, 120);
  if (!serverId) {
    return { status: 400, jsonBody: { error: 'serverId is required' } };
  }

  const hostId = body.hostId || session.hostId;
  if (!hostId) {
    return { status: 400, jsonBody: { error: 'Session has no assigned host' } };
  }
  const target = await resolveCommandTarget(store, member, { hostId, sessionId, type: EVENT_TYPES.MCP_OAUTH_START });
  if (target.error) return target.error;

  const requestId = sanitizeId(body.requestId, '') || crypto.randomUUID();
  const callbackMode = String(body.callbackMode || 'auto').trim().toLowerCase();
  const callbackUrl = `${resolvePublicOrigin(request)}/api/mcp/oauth/callback`;
  const redirectUri = callbackMode === 'cloud' ? callbackUrl : '';

  const envelope = buildEnvelope(
    EVENT_TYPES.MCP_OAUTH_START,
    {
      requestId,
      serverId,
      forceReauth: Boolean(body.forceReauth),
      callbackMode,
      redirectUri,
      workspacePath: target.workspacePath,
      externalSessionId: target.externalSessionId,
      memberId: member.memberId,
    },
    { sessionId },
  );

  try {
    const dispatched = await sendToGroup({ group: hostGroup(hostId), message: envelope });
    if (!dispatched.sent) return { status: 503, jsonBody: { error: 'command_dispatch_failed' } };
  } catch {
    return {
      status: 502,
      jsonBody: { error: 'Failed to dispatch MCP OAuth start to host' },
    };
  }

  return {
    status: 202,
    jsonBody: {
      ok: true,
      requestId,
      sessionId,
      hostId,
      serverId,
      callbackUrl,
    },
  };
}

async function handleMcpOAuthRegister(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth || !hostAuth.hostId) {
    return { status: 401, jsonBody: { error: 'Unauthorized host' } };
  }

  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) {
    return { status: 400, jsonBody: { error: 'Invalid sessionId' } };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const authorizationId = String(body.authorizationId || '').trim().slice(0, 256);
  const serverId = String(body.serverId || '').trim().slice(0, 120);
  if (!authorizationId || !serverId) {
    return { status: 400, jsonBody: { error: 'authorizationId and serverId are required' } };
  }

  const entry = registerPendingOAuthState({
    authorizationId,
    hostId: hostAuth.hostId,
    sessionId,
    serverId,
    ttlMs: body.expiresInMs,
  });
  if (!entry) {
    return { status: 400, jsonBody: { error: 'Invalid OAuth registration payload' } };
  }

  return {
    status: 200,
    jsonBody: {
      ok: true,
      authorizationId: entry.authorizationId,
      expiresAt: new Date(entry.expiresAt).toISOString(),
    },
  };
}

async function handleMcpOAuthCallback(request) {
  let parsedUrl;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    return {
      status: 400,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      body: renderOAuthCallbackHtml({
        ok: false,
        title: 'Invalid OAuth callback',
        message: 'The callback URL could not be parsed.',
      }),
    };
  }

  const state = String(parsedUrl.searchParams.get('state') || '').trim();
  const error = String(parsedUrl.searchParams.get('error') || '').trim();
  const errorDescription = String(parsedUrl.searchParams.get('error_description') || '').trim();

  if (!state) {
    return {
      status: 400,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      body: renderOAuthCallbackHtml({
        ok: false,
        title: 'Missing OAuth state',
        message: 'No authorization state parameter was included in the callback.',
      }),
    };
  }

  const entry = consumePendingOAuthState(state);
  if (!entry) {
    return {
      status: 410,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      body: renderOAuthCallbackHtml({
        ok: false,
        title: 'Authorization expired',
        message: 'This sign-in request has expired or was already completed. Please start sign-in again from Web Agent Hub.',
      }),
    };
  }

  const callbackEnvelope = buildEnvelope(
    EVENT_TYPES.MCP_OAUTH_CALLBACK,
    {
      authorizationId: entry.authorizationId,
      callbackUrl: request.url,
      serverId: entry.serverId,
      ...(error ? { error, errorDescription } : {}),
    },
    { sessionId: entry.sessionId },
  );

  try {
    const dispatched = await sendToGroup({ group: hostGroup(entry.hostId), message: callbackEnvelope });
    if (!dispatched.sent) throw new Error('command_dispatch_failed');
  } catch {
    return {
      status: 502,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      body: renderOAuthCallbackHtml({
        ok: false,
        title: 'Could not reach host',
        message: 'Authorized, but failed to relay callback to the host. Please start sign-in again.',
      }),
    };
  }

  if (error) {
    await sendToGroup({
      group: sessionGroup(entry.sessionId),
      message: buildEnvelope(
        EVENT_TYPES.MCP_STATUS,
        {
          serverId: entry.serverId,
          displayName: entry.serverId,
          status: 'error',
          error: errorDescription || error,
        },
        { sessionId: entry.sessionId },
      ),
    }).catch(() => {});

    return {
      status: 400,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      body: renderOAuthCallbackHtml({
        ok: false,
        title: `Sign-in to ${entry.serverId} failed`,
        message: errorDescription || error,
      }),
    };
  }

  return {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    body: renderOAuthCallbackHtml({
      ok: true,
      title: `Signed in to ${entry.serverId}`,
      message: 'Your credentials were handed back to the host. The MCP server is reconnecting automatically without restarting your session.',
    }),
  };
}

async function handleMcpToggle(request) {
  const member = await authenticateMemberRequest(request);
  if (!member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }

  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) {
    return { status: 400, jsonBody: { error: 'Invalid sessionId' } };
  }

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) {
    return { status: 404, jsonBody: { error: 'Session not found' } };
  }
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const serverId = String(body.serverId || '').trim().slice(0, 120);
  if (!serverId || typeof body.enabled !== 'boolean') {
    return { status: 400, jsonBody: { error: 'serverId and boolean enabled are required' } };
  }

  const hostId = body.hostId || session.hostId;
  if (!hostId) {
    return { status: 400, jsonBody: { error: 'Session has no assigned host' } };
  }
  const target = await resolveCommandTarget(store, member, { hostId, sessionId, type: EVENT_TYPES.MCP_TOGGLE });
  if (target.error) return target.error;

  const requestId = sanitizeId(body.requestId, '') || crypto.randomUUID();
  const envelope = buildEnvelope(
    EVENT_TYPES.MCP_TOGGLE,
    {
      requestId,
      serverId,
      enabled: body.enabled,
      workspacePath: target.workspacePath,
      externalSessionId: target.externalSessionId,
    },
    { sessionId },
  );

  try {
    const dispatched = await sendToGroup({ group: hostGroup(hostId), message: envelope });
    if (!dispatched.sent) return { status: 503, jsonBody: { error: 'command_dispatch_failed' } };
  } catch {
    return {
      status: 502,
      jsonBody: { error: 'Failed to dispatch MCP toggle to host' },
    };
  }

  return {
    status: 202,
    jsonBody: {
      ok: true,
      requestId,
      sessionId,
      hostId,
      serverId,
      enabled: body.enabled,
    },
  };
}

function validateLoopbackCallbackUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'callbackUrl must be a non-empty string' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: 'Invalid loopback callback URL' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid loopback callback URL format' };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, error: 'Only http:// loopback callback URLs are allowed' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Callback URL must not contain credentials' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    return { ok: false, error: 'Callback URL host must be 127.0.0.1 or localhost' };
  }
  if (!parsed.port || !/^\d{1,5}$/.test(parsed.port)) {
    return { ok: false, error: 'Callback URL must include an explicit port' };
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: 'Callback URL port out of range' };
  }
  return { ok: true, url: parsed.toString(), host, port };
}

async function handleMcpOAuthRelay(request) {
  const member = await authenticateMemberRequest(request);
  if (!member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }

  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) {
    return { status: 400, jsonBody: { error: 'Invalid sessionId' } };
  }

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) {
    return { status: 404, jsonBody: { error: 'Session not found' } };
  }
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const serverId = String(body.serverId || '').trim().slice(0, 120);
  if (!serverId) {
    return { status: 400, jsonBody: { error: 'serverId is required' } };
  }

  const validation = validateLoopbackCallbackUrl(body.callbackUrl);
  if (!validation.ok) {
    return { status: 400, jsonBody: { error: validation.error } };
  }

  const hostId = body.hostId || session.hostId;
  if (!hostId) {
    return { status: 400, jsonBody: { error: 'Session has no assigned host' } };
  }
  const target = await resolveCommandTarget(store, member, { hostId, sessionId, type: EVENT_TYPES.MCP_OAUTH_CALLBACK });
  if (target.error) return target.error;

  const envelope = buildEnvelope(
    EVENT_TYPES.MCP_OAUTH_CALLBACK,
    {
      serverId,
      callbackUrl: validation.url,
      workspacePath: target.workspacePath,
      externalSessionId: target.externalSessionId,
    },
    { sessionId },
  );

  try {
    const dispatched = await sendToGroup({ group: hostGroup(hostId), message: envelope });
    if (!dispatched.sent) return { status: 503, jsonBody: { error: 'command_dispatch_failed' } };
  } catch {
    return {
      status: 502,
      jsonBody: { error: 'Failed to relay loopback OAuth callback to host' },
    };
  }

  return {
    status: 202,
    jsonBody: {
      ok: true,
      sessionId,
      hostId,
      serverId,
      mode: 'loopback',
    },
  };
}

app.http('mcpOAuthStart', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/mcp/oauth/start',
  handler: handleMcpOAuthStart,
});

app.http('mcpOAuthRegister', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/mcp/oauth/register',
  handler: handleMcpOAuthRegister,
});

app.http('mcpOAuthCallback', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'mcp/oauth/callback',
  handler: handleMcpOAuthCallback,
});

app.http('mcpOAuthRelay', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/mcp/oauth/relay',
  handler: handleMcpOAuthRelay,
});

app.http('mcpToggle', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/mcp/toggle',
  handler: handleMcpToggle,
});

module.exports = {
  handleMcpOAuthStart,
  handleMcpOAuthRegister,
  handleMcpOAuthCallback,
  handleMcpOAuthRelay,
  handleMcpToggle,
  validateLoopbackCallbackUrl,
  registerPendingOAuthState,
  consumePendingOAuthState,
  renderOAuthCallbackHtml,
  _pendingOAuthStates: pendingOAuthStates,
};
