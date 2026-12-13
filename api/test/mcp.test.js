'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signSessionToken, sha256Hex } = require('../src/lib/auth');
const { getStore, resetStoreForTest } = require('../src/lib/store');
const {
  handleMcpOAuthStart,
  handleMcpOAuthRegister,
  handleMcpOAuthCallback,
  handleMcpOAuthRelay,
  handleMcpToggle,
  registerPendingOAuthState,
  consumePendingOAuthState,
  renderOAuthCallbackHtml,
  _pendingOAuthStates,
} = require('../src/functions/mcp');

function setupTestEnv(t) {
  process.env.HUB_SESSION_SECRET = 'mcp-test-secret-key-1234567890';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    {
      memberId: 'owner',
      displayName: 'Owner',
      role: 'owner',
      passcode: `sha256:${sha256Hex('pass123')}`,
      allowedHosts: ['*'],
    },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'copilot-pc': 'host-secret-token-123',
  });
  const previousConnection = process.env.WEB_PUBSUB_CONNECTION_STRING;
  const previousFetch = globalThis.fetch;
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.test;AccessKey=dummy-test-key';
  globalThis.fetch = async () => ({ ok: true, status: 202 });
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousConnection === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = previousConnection;
  });
}

function makeMemberCookie() {
  const token = signSessionToken('owner', process.env);
  return `hub_session=${encodeURIComponent(token)}`;
}

test('MCP OAuth state registration, consumption, and HTML escaping', () => {
  _pendingOAuthStates.clear();
  const entry = registerPendingOAuthState({
    authorizationId: 'state-abc-123',
    hostId: 'copilot-pc',
    sessionId: 'sess-1',
    serverId: 'workiq',
    ttlMs: 60_000,
  });
  assert.ok(entry);
  assert.equal(entry.serverId, 'workiq');

  const consumed = consumePendingOAuthState('state-abc-123');
  assert.equal(consumed.hostId, 'copilot-pc');
  assert.equal(consumed.sessionId, 'sess-1');
  // Second consume returns null (single-use)
  assert.equal(consumePendingOAuthState('state-abc-123'), null);

  const html = renderOAuthCallbackHtml({
    ok: false,
    title: '<script>alert(1)</script>',
    message: 'Err "quoted" & <tag>',
    serverId: 'workiq',
  });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('Err &quot;quoted&quot; &amp; &lt;tag&gt;'));
});

test('MCP OAuth register + callback relay flow validates host auth and state', async (t) => {
  setupTestEnv(t);
  resetStoreForTest();
  _pendingOAuthStates.clear();

  // Unauthorized host rejected
  const unauthRes = await handleMcpOAuthRegister({
    params: { sessionId: 'sess-1' },
    headers: new Map([['x-hub-host-id', 'copilot-pc'], ['authorization', 'Bearer wrong']]),
    json: async () => ({ authorizationId: 'st-1', serverId: 'workiq' }),
  });
  assert.equal(unauthRes.status, 401);

  // Authorized host registers pending OAuth state
  const regRes = await handleMcpOAuthRegister({
    params: { sessionId: 'sess-1' },
    headers: new Map([['x-hub-host-id', 'copilot-pc'], ['authorization', 'Bearer host-secret-token-123']]),
    json: async () => ({ authorizationId: 'st-1', serverId: 'workiq' }),
  });
  assert.equal(regRes.status, 200);
  assert.equal(regRes.jsonBody.ok, true);

  // Callback with missing state -> 400
  const missingStateRes = await handleMcpOAuthCallback({
    url: 'https://hub.example.test/api/mcp/oauth/callback?code=xyz',
  });
  assert.equal(missingStateRes.status, 400);

  // Callback with valid state -> 200 HTML
  const okCbRes = await handleMcpOAuthCallback({
    url: 'https://hub.example.test/api/mcp/oauth/callback?state=st-1&code=auth-code-999',
  });
  assert.equal(okCbRes.status, 200);
  assert.match(okCbRes.body, /Signed in to workiq/);

  // Replaying same state -> 410 expired/consumed
  const replayRes = await handleMcpOAuthCallback({
    url: 'https://hub.example.test/api/mcp/oauth/callback?state=st-1&code=auth-code-999',
  });
  assert.equal(replayRes.status, 410);
});

test('MCP OAuth start and toggle endpoints validate auth and payload', async (t) => {
  setupTestEnv(t);
  resetStoreForTest();
  const store = getStore();
  await store.upsertHost({ hostId: 'copilot-pc' });
  await store.createSession({
    sessionId: 'sess-1',
    hostId: 'copilot-pc',
    memberId: 'owner',
    title: 'MCP Test',
  });
  const cookie = makeMemberCookie();

  const badStart = await handleMcpOAuthStart({
    url: 'https://hub.example.test/api/sessions/sess-1/mcp/oauth/start',
    params: { sessionId: 'sess-1' },
    headers: new Map([['cookie', cookie]]),
    json: async () => ({ hostId: 'copilot-pc' }),
  });
  assert.equal(badStart.status, 400);

  const okStart = await handleMcpOAuthStart({
    url: 'https://hub.example.test/api/sessions/sess-1/mcp/oauth/start',
    params: { sessionId: 'sess-1' },
    headers: new Map([['cookie', cookie]]),
    json: async () => ({ hostId: 'copilot-pc', serverId: 'workiq' }),
  });
  assert.equal(okStart.status, 202);
  assert.equal(okStart.jsonBody.serverId, 'workiq');
  assert.equal(okStart.jsonBody.callbackUrl, 'https://hub.example.test/api/mcp/oauth/callback');

  const badToggle = await handleMcpToggle({
    url: 'https://hub.example.test/api/sessions/sess-1/mcp/toggle',
    params: { sessionId: 'sess-1' },
    headers: new Map([['cookie', cookie]]),
    json: async () => ({ hostId: 'copilot-pc', serverId: 'workiq', enabled: 'yes' }),
  });
  assert.equal(badToggle.status, 400);

  const okToggle = await handleMcpToggle({
    url: 'https://hub.example.test/api/sessions/sess-1/mcp/toggle',
    params: { sessionId: 'sess-1' },
    headers: new Map([['cookie', cookie]]),
    json: async () => ({ hostId: 'copilot-pc', serverId: 'workiq', enabled: false }),
  });
  assert.equal(okToggle.status, 202);
  assert.equal(okToggle.jsonBody.enabled, false);

  const badRelay = await handleMcpOAuthRelay({
    url: 'https://hub.example.test/api/sessions/sess-1/mcp/oauth/relay',
    params: { sessionId: 'sess-1' },
    headers: new Map([['cookie', cookie]]),
    json: async () => ({ hostId: 'copilot-pc', serverId: 'workiq', callbackUrl: 'https://evil.example/cb?code=1' }),
  });
  assert.equal(badRelay.status, 400);

  const okRelay = await handleMcpOAuthRelay({
    url: 'https://hub.example.test/api/sessions/sess-1/mcp/oauth/relay',
    params: { sessionId: 'sess-1' },
    headers: new Map([['cookie', cookie]]),
    json: async () => ({ hostId: 'copilot-pc', serverId: 'workiq', callbackUrl: 'http://127.0.0.1:12798/?code=abc&state=xyz' }),
  });
  assert.equal(okRelay.status, 202);
  assert.equal(okRelay.jsonBody.mode, 'loopback');
});
