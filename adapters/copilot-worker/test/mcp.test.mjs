import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readDisabledMcpServers,
  writeDisabledMcpServer,
  normalizeSdkMcpStatus,
  formatMcpDisplayName,
  extractMcpAuthErrorFromToolResult,
  handleSdkMcpEvent,
  validateLoopbackCallbackUrl,
  createMcpController,
} from '../src/mcp.mjs';

test('MCP SDK loading receives the runtime used to start its client', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-mcp-sdk-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let loadedBin;
  let clientBin;
  const ctrl = createMcpController({
    configDir: root, env: {}, copilotBin: 'mcp-runtime',
    sdkLoader: async ({ copilotBin }) => {
      loadedBin = copilotBin;
      return { CopilotClient: class {
        constructor(options) { clientBin = options.cliPath; }
        async start() {}
        async stop() {}
        async createSession() { return { rpc: { mcp: { list: async () => ({ servers: [] }) } } }; }
      } };
    },
  });
  t.after(() => ctrl.disposeAll());
  const result = await ctrl.listMcpServers({ sessionId: 'sdk-path', workspaceDir: root });
  assert.equal(loadedBin, 'mcp-runtime');
  assert.equal(clientBin, loadedBin);
  assert.deepEqual(result.servers, []);
});

test('readDisabledMcpServers & writeDisabledMcpServer round-trip settings.json safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-mcp-settings-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', disabledMcpServers: ['exp-platform'] }, null, 2));

    assert.deepEqual(readDisabledMcpServers(settingsPath).disabledMcpServers, ['exp-platform']);

    // Disable workiq
    const r1 = writeDisabledMcpServer(settingsPath, 'workiq', false);
    assert.deepEqual(r1.disabledMcpServers, ['exp-platform', 'workiq']);

    // Enable exp-platform
    const r2 = writeDisabledMcpServer(settingsPath, 'exp-platform', true);
    assert.deepEqual(r2.disabledMcpServers, ['workiq']);

    // Preserve unrelated keys
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(raw.theme, 'dark');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeSdkMcpStatus, formatMcpDisplayName, and extractMcpAuthErrorFromToolResult', () => {
  assert.equal(normalizeSdkMcpStatus('needs-auth'), 'auth_required');
  assert.equal(normalizeSdkMcpStatus('connected'), 'connected');
  assert.equal(normalizeSdkMcpStatus('pending'), 'connecting');
  assert.equal(normalizeSdkMcpStatus('failed'), 'error');
  assert.equal(formatMcpDisplayName('workiq'), 'Work IQ');
  assert.equal(formatMcpDisplayName('exp-platform'), 'Exp Platform');

  const authHit = extractMcpAuthErrorFromToolResult({
    mcpServerName: 'workiq',
    error: { message: 'HTTP 401 Unauthorized: token expired' },
  });
  assert.ok(authHit);
  assert.equal(authHit.serverId, 'workiq');
  assert.match(authHit.error, /401/);

  const nonAuth = extractMcpAuthErrorFromToolResult({
    mcpServerName: 'workiq',
    error: { message: 'Invalid JSON argument' },
  });
  assert.equal(nonAuth, null);
});

test('handleSdkMcpEvent emits normalized status updates for SDK MCP events', () => {
  const emitted = [];
  const emit = (payload) => emitted.push(payload);
  const meta = { mcpServers: new Map() };

  handleSdkMcpEvent({
    type: 'session.mcp_servers_loaded',
    data: {
      servers: [
        { name: 'workiq', status: 'needs-auth' },
        { name: 'ado', status: 'connected' },
      ],
    },
  }, meta, { onMcpStatus: emit });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].serverId, 'workiq');
  assert.equal(emitted[0].status, 'auth_required');
  assert.equal(emitted[0].blocking, false);

  handleSdkMcpEvent({
    type: 'mcp.oauth_required',
    data: { serverName: 'workiq', authorizationUrl: 'https://login.microsoftonline.com/authorize' },
  }, meta, { onMcpStatus: emit });
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].blocking, true);
  assert.equal(emitted[1].authUrl, 'https://login.microsoftonline.com/authorize');

  handleSdkMcpEvent({
    type: 'mcp.oauth_completed',
    data: { serverName: 'workiq', success: true },
  }, meta, { onMcpStatus: emit });
  assert.equal(emitted.length, 3);
  assert.equal(emitted[2].status, 'connected');
});

test('MCP errors strip ANSI before authentication detection, summary truncation and passive caching', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-mcp-ansi-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const colored = `${'\x1b[31m'.repeat(100)}401 Unauthorized: actionable detail\x1b[0m`;
  const expected = '401 Unauthorized: actionable detail';
  assert.equal(extractMcpAuthErrorFromToolResult({ mcpServerName: 'example', error: colored }).error, expected);
  const statuses = [];
  const meta = { servers: new Map() };
  for (const event of [
    { type: 'session.mcp_servers_loaded', data: { servers: [{ name: 'example', status: 'error', error: colored }] } },
    { type: 'session.mcp_server_status_changed', data: { name: 'example', status: 'error', error: colored } },
  ]) {
    handleSdkMcpEvent(event, meta, { onMcpStatus: (status) => statuses.push(status) });
  }
  assert.deepEqual(statuses.map((status) => status.error), [expected, expected]);
  const activeSdkSessions = new Map([['hub', { rpc: { mcp: {
    async list() { return { servers: [{ name: 'example', status: 'error', error: colored }] }; },
  } } }]]);
  const ctrl = createMcpController({ activeSdkSessions, configDir: tmpDir, env: {} });
  const live = await ctrl.listMcpServers({ sessionId: 'hub' });
  assert.equal(live.servers[0].error, expected);
  activeSdkSessions.clear();
  const passive = await ctrl.listMcpServers({ passiveOnly: true });
  assert.equal(passive.servers[0].error, expected);
});

for (const participantId of ['', 'host']) {
test(`createMcpController reuses ${participantId || 'direct'} active SDK session for list, oauth, reconnect, and toggle`, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-mcp-ctrl-'));
  try {
    const calls = [];
    const activeSdkSessions = new Map();
    const fakeSession = {
      rpc: {
        mcp: {
          list: async () => {
            calls.push('list');
            return {
              servers: [
                { name: 'workiq', status: 'needs-auth', source: 'user' },
                { name: 'ado', status: 'connected', source: 'user' },
              ],
            };
          },
          oauth: {
            login: async (args) => {
              calls.push(['oauth.login', args]);
              return {
                authorizationUrl: 'https://login.example/auth?state=abc',
                authorizationId: 'auth-123',
                expiresInSeconds: 300,
              };
            },
            complete: async (args) => {
              calls.push(['oauth.complete', args]);
              return { ok: true };
            },
          },
          restartServer: async (args) => {
            calls.push(['restartServer', args]);
            return { ok: true };
          },
          listTools: async () => {
            calls.push('listTools');
            return { tools: [{ name: 'workiq-ask' }, { name: 'workiq-fetch' }] };
          },
          disable: async (args) => {
            calls.push(['disable', args]);
            return { ok: true };
          },
          reload: async () => {
            calls.push('reload');
            return { ok: true };
          },
        },
      },
    };
    const activeKey = participantId ? `hub-sess-1#p:${participantId}` : 'hub-sess-1';
    activeSdkSessions.set('other-room#p:host', { rpc: { mcp: {
      list: async () => { throw new Error('must not use another room'); },
    } } });
    activeSdkSessions.set(activeKey, fakeSession);

    const ctrl = createMcpController({
      activeSdkSessions,
      configDir: tmpDir,
      env: {},
      sdkLoader: async () => { throw new Error('must not create an unrelated SDK session'); },
    });

    const listRes = await ctrl.listMcpServers({ sessionId: 'hub-sess-1' });
    assert.equal(listRes.supported, true);
    assert.equal(listRes.servers.length, 2);
    assert.equal(listRes.servers[0].status, 'auth_required');

    const statusUpdates = [];
    const oauthRes = await ctrl.startMcpOAuth({
      sessionId: 'hub-sess-1',
      serverId: 'workiq',
      onStatus: (s) => statusUpdates.push(s),
    });
    assert.equal(oauthRes.authorizationUrl, 'https://login.example/auth?state=abc');

    const completeRes = await ctrl.completeMcpOAuth({
      sessionId: 'hub-sess-1',
      serverId: 'workiq',
      authorizationId: 'auth-123',
      callbackUrl: 'https://hub.example.test/api/mcp/oauth/callback?state=auth-123&code=xyz',
      onStatus: (s) => statusUpdates.push(s),
    });
    assert.equal(completeRes.ok, true);
    assert.equal(statusUpdates.at(-1).status, 'connected');

    if (participantId) {
      activeSdkSessions.set('hub-sess-1#p:sibling', fakeSession);
      activeSdkSessions.delete(activeKey);
      await ctrl.reconnectMcpServer({ sessionId: 'hub-sess-1', serverId: 'workiq' });
      assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'restartServer'));
    }

    const toggleRes = await ctrl.toggleMcpServer({
      sessionId: 'hub-sess-1',
      serverId: 'workiq',
      enabled: false,
    });
    assert.equal(toggleRes.supported, true);
    assert.deepEqual(readDisabledMcpServers(path.join(tmpDir, 'settings.json')).disabledMcpServers, ['workiq']);
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'disable'));
    assert.ok(calls.includes('reload'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

}

test('validateLoopbackCallbackUrl enforces strict loopback-only SSRF guardrails without echoing secrets', () => {
  const ok1 = validateLoopbackCallbackUrl('http://127.0.0.1:12798/?code=secret_code_123&state=xyz');
  assert.equal(ok1.ok, true);
  assert.equal(ok1.host, '127.0.0.1');
  assert.equal(ok1.port, 12798);

  const ok2 = validateLoopbackCallbackUrl('http://localhost:8080/callback?code=abc');
  assert.equal(ok2.ok, true);
  assert.equal(ok2.host, 'localhost');
  assert.equal(ok2.port, 8080);

  const badUrls = [
    'https://127.0.0.1:12798/?code=secret_code_123',
    'http://169.254.169.254:80/latest/meta-data/?code=secret_code_123',
    'http://evil.example.com:12798/?code=secret_code_123',
    'http://127.0.0.1/?code=secret_code_123',
    'http://user:pass@127.0.0.1:12798/?code=secret_code_123',
    'http://127.0.0.1:12798/?code=secret_code_123\r\nX-Inject: 1',
    'file:///etc/passwd',
    '',
  ];
  for (const raw of badUrls) {
    const res = validateLoopbackCallbackUrl(raw);
    assert.equal(res.ok, false, `expected reject for ${raw}`);
    assert.ok(!res.error.includes('secret_code_123'), 'error message must never echo OAuth code');
  }
});

test('completeMcpOAuth supports loopback relay mode (no authorizationId), blocks SSRF, and reconnects server', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-mcp-loopback-'));
  try {
    const fetched = [];
    const restarted = [];
    const activeSdkSessions = new Map();
    activeSdkSessions.set('hub-sess-lb', {
      rpc: {
        mcp: {
          restartServer: async (args) => {
            restarted.push(args.serverName);
            return { ok: true };
          },
          listTools: async () => ({ tools: [{ name: 'workiq-ask' }] }),
        },
      },
    });

    const ctrl = createMcpController({
      activeSdkSessions,
      configDir: tmpDir,
      env: {},
      fetchImpl: async (url, opts) => {
        fetched.push({ url, method: opts.method, redirect: opts.redirect });
        return { status: 200, ok: true };
      },
    });

    // SSRF attempt must be rejected before fetch is ever called
    const ssrfStatuses = [];
    const ssrfRes = await ctrl.completeMcpOAuth({
      sessionId: 'hub-sess-lb',
      serverId: 'workiq',
      callbackUrl: 'http://169.254.169.254:80/latest/meta-data/',
      onStatus: (s) => ssrfStatuses.push(s),
    });
    assert.equal(ssrfRes.ok, false);
    assert.equal(fetched.length, 0);
    assert.equal(ssrfStatuses.at(-1).status, 'error');

    // Valid loopback callback forwards locally with redirect: manual and triggers reconnect
    const okStatuses = [];
    const okRes = await ctrl.completeMcpOAuth({
      sessionId: 'hub-sess-lb',
      serverId: 'workiq',
      callbackUrl: 'http://127.0.0.1:12798/?code=live_code&state=live_state',
      onStatus: (s) => okStatuses.push(s),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.mode, 'loopback');
    assert.equal(okRes.status, 200);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0].method, 'GET');
    assert.equal(fetched[0].redirect, 'manual');
    assert.deepEqual(restarted, ['workiq']);
    assert.equal(okStatuses.at(-1).status, 'connected');
    assert.equal(okStatuses.at(-1).toolCount, 1);

    // Non-2xx/3xx loopback response surfaces error without reconnecting
    const failRes = await ctrl.completeMcpOAuth({
      sessionId: 'hub-sess-lb',
      serverId: 'workiq',
      callbackUrl: 'http://127.0.0.1:12798/?code=expired',
      fetchImpl: async () => ({ status: 500, ok: false }),
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.status, 500);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
