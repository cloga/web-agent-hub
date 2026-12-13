import test from 'node:test';
import assert from 'node:assert/strict';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

test('WebAgentHubBridge routes mcp.list, mcp.oauth_start, mcp.reconnect, and mcp.toggle commands', async () => {
  const sent = [];
  const calls = [];

  const runner = {
    async listMcpServers(opts) {
      calls.push(['list', opts.sessionId]);
      return {
        supported: true,
        servers: [{ serverId: 'workiq', displayName: 'Work IQ', status: 'auth_required', enabled: true }],
      };
    },
    async startMcpOAuth(opts) {
      calls.push(['oauth_start', opts.serverId]);
      opts.onStatus({
        serverId: opts.serverId,
        displayName: 'Work IQ',
        status: 'connecting',
        authUrl: 'https://login.example/auth',
        blocking: true,
      });
      return { ok: true };
    },
    async reconnectMcpServer(opts) {
      calls.push(['reconnect', opts.serverId]);
      opts.onStatus({
        serverId: opts.serverId,
        displayName: 'Work IQ',
        status: 'connected',
        toolsCount: 4,
      });
      return { ok: true };
    },
    async toggleMcpServer(opts) {
      calls.push(['toggle', opts.serverId, opts.enabled]);
      return {
        ok: true,
        supported: true,
        servers: [{ serverId: 'workiq', displayName: 'Work IQ', status: 'disabled', enabled: false }],
      };
    },
    async completeMcpOAuth(opts) {
      calls.push(['oauth_callback', opts.serverId, opts.authorizationId, opts.callbackUrl]);
      opts.onStatus({
        serverId: opts.serverId,
        displayName: 'Work IQ',
        status: 'connected',
        toolCount: 13,
      });
      return { ok: true };
    },
  };

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.com',
    hostId: 'test-host',
    hostToken: 'secret',
    runner,
  });

  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    sent.push({ sessionId, type, turnId, payload });
  };

  await bridge._handleMcpList({ type: 'mcp.list', sessionId: 'sess-1', payload: {} });
  await bridge._handleMcpOAuthStart({ type: 'mcp.oauth_start', sessionId: 'sess-1', payload: { serverId: 'workiq' } });
  await bridge._handleMcpReconnect({ type: 'mcp.reconnect', sessionId: 'sess-1', payload: { serverId: 'workiq' } });
  await bridge._handleMcpToggle({ type: 'mcp.toggle', sessionId: 'sess-1', payload: { serverId: 'workiq', enabled: false } });
  await bridge._handleMcpOAuthCallback({
    type: 'mcp.oauth_callback',
    sessionId: 'sess-1',
    payload: { serverId: 'workiq', callbackUrl: 'http://127.0.0.1:12798/?code=abc&state=xyz' },
  });

  assert.deepEqual(calls, [
    ['list', 'sess-1'],
    ['oauth_start', 'workiq'],
    ['reconnect', 'workiq'],
    ['toggle', 'workiq', false],
    ['oauth_callback', 'workiq', '', 'http://127.0.0.1:12798/?code=abc&state=xyz'],
  ]);

  assert.equal(sent[0].type, 'mcp.servers');
  assert.equal(sent[0].payload.servers[0].serverId, 'workiq');
  assert.equal(sent[1].type, 'mcp.status');
  assert.equal(sent[1].payload.status, 'connecting');
  assert.equal(sent[2].type, 'mcp.status');
  assert.equal(sent[2].payload.status, 'connected');
  assert.equal(sent[3].type, 'mcp.servers');
  assert.equal(sent[3].payload.servers[0].enabled, false);
  assert.equal(sent[4].type, 'mcp.status');
  assert.equal(sent[4].payload.status, 'connected');
});
