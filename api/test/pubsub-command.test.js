'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const load = Module._load;
Module._load = function (name, ...args) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return load.call(this, name, ...args);
};
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { handlePubsubCommand } = require('../src/functions/pubsub');
const { handleMcpOAuthStart, handleMcpOAuthRelay, handleMcpToggle } = require('../src/functions/mcp');

async function setup(t) {
  process.env.HUB_SESSION_SECRET = 'pubsub-command-test-secret-123456789';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'family', role: 'family', allowedHosts: ['pc', 'other'], workspaceKey: 'family-root' },
    { memberId: 'denied', role: 'family', allowedHosts: [] },
  ]);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.test;AccessKey=dummy-test-key';
  const originalFetch = globalThis.fetch;
  const messages = [];
  globalThis.fetch = async (url, options) => {
    messages.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 202 };
  };
  t.after(() => { globalThis.fetch = originalFetch; delete process.env.WEB_PUBSUB_CONNECTION_STRING; });
  const store = new MemoryStore();
  resetStoreForTest(store);
  await store.upsertHost({ hostId: 'pc' });
  await store.upsertHost({ hostId: 'other' });
  store.sessions.set('mine', { sessionId: 'mine', memberId: 'family', hostId: 'pc',
    workspaceId: 'ws', workspacePath: 'C:\\safe-workspace', dshSessionId: 'native-session' });
  return { store, messages };
}
function request(body, memberId = 'family') {
  return { url: 'https://hub.example/api/pubsub/command', headers: new Map(memberId
    ? [['cookie', `hub_session=${signSessionToken(memberId, process.env)}`]] : []), json: async () => body };
}
const command = (type = 'mcp.list', payload = {}, extra = {}) => ({ hostId: 'pc', sessionId: 'mine', type, payload, ...extra });

test('relay requires member auth and accepts only exact legacy control types, never auth/raw envelopes', async (t) => {
  const { messages } = await setup(t);
  assert.equal((await handlePubsubCommand(request(command(), null))).status, 401);
  for (const type of ['github.auth_start', 'github.auth_cancel', 'github.auth_action', 'github.auth_status',
    'azure.auth_start', 'azure.auth_action', 'turn.start', 'sendToGroup', '__proto__',
    'mcp.oauth_start', 'mcp.oauth_callback', 'mcp.toggle']) {
    const result = await handlePubsubCommand(request(command(type, { type: 'mcp.list' })));
    assert.equal(result.status, 400);
    assert.equal(result.headers['Cache-Control'], 'no-store');
  }
  assert.equal(messages.length, 0);
});

test('authorized legacy commands preserve safe payload fields and derive identity/workspace from server session', async (t) => {
  const { messages } = await setup(t);
  const cases = [
    ['mcp.reconnect', { serverId: 'server' }],
    ['mcp.list', {}],
    ['turn.cancel', {}],
    ['turn.approval_decision', { approvalId: 'approval-123', decision: 'allowed-once' }],
    ['turn.question_answer', { questionId: 'question-123', cancelled: false,
      answers: [{ id: 'q1', selected: ['option'], custom: 'answer' }] }],
    ['file.fetch', { requestId: 'fetch-123', path: 'image.png' }],
  ];
  for (const [type, payload] of cases) {
    const result = await handlePubsubCommand(request(command(type, { ...payload,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' }, workspacePath: 'C:\\private',
      type: 'github.auth_start', githubContext: { profileId: 'injected' },
    }, { turnId: 'turn-123' })));
    assert.equal(result.status, 202, type);
    assert.deepEqual(result.jsonBody, { ok: true });
    const sent = messages.at(-1).body;
    assert.equal(sent.type, type);
    assert.equal(sent.hostId, 'pc');
    assert.equal(sent.sessionId, 'mine');
    assert.equal(sent.turnId, 'turn-123');
    assert.equal(sent.payload.githubContext, undefined);
    assert.notEqual(sent.payload.workspacePath, 'C:\\private');
    if (type === 'file.fetch' || type.startsWith('mcp.')) {
      assert.equal(sent.payload.workspacePath, 'C:\\safe-workspace');
    }
    if (type === 'file.fetch') {
      assert.deepEqual(sent.payload.member, { memberId: 'family', role: 'family', workspaceKey: 'family-root' });
      assert.equal(sent.payload.path, 'image.png');
      assert.equal(sent.payload.requestId, 'fetch-123');
    }
    assert.match(messages.at(-1).url, /host%3Apc/);
  }
  assert.equal(messages.length, cases.length);
});

test('relay denies unassigned hosts, missing sessions, disabled nodes and revoked ACLs including room participants', async (t) => {
  const { store, messages } = await setup(t);
  assert.equal((await handlePubsubCommand(request(command(), 'denied'))).status, 403);
  assert.equal((await handlePubsubCommand(request(command('mcp.list', {}, { sessionId: 'missing' })))).status, 404);
  assert.equal((await handlePubsubCommand(request(command('mcp.list', {}, { hostId: 'other' })))).status, 403);
  assert.equal((await handlePubsubCommand(request(command('mcp.list', {}, { hostId: '../pc' })))).status, 400);
  store.sessions.set('room', { sessionId: 'room', memberId: 'owner', kind: 'room', hostId: 'pc',
    participants: ['agent-on-other'], participantConfigs: { 'agent-on-other': { hostId: 'other', workspacePath: 'C:\\room-workspace' } } });
  const room = command('mcp.list', {}, { sessionId: 'room', hostId: 'other' });
  assert.equal((await handlePubsubCommand(request(room))).status, 202);
  assert.equal(messages.at(-1).body.payload.workspacePath, 'C:\\room-workspace');
  assert.equal((await handlePubsubCommand(request({ ...room, hostId: 'pc' }))).status, 403);
  await store.saveAgentNode({ agentId: 'other', allowedMembers: ['owner'] });
  assert.equal((await handlePubsubCommand(request(room))).status, 403);
  assert.equal((await handlePubsubCommand(request(room, 'owner'))).status, 202);
  await store.saveAgentNode({ agentId: 'other', enabled: false });
  assert.equal((await handlePubsubCommand(request(room, 'owner'))).status, 403);
});

test('malformed payloads and transport failures fail explicitly without sending auth/workspace overrides', async (t) => {
  const { messages } = await setup(t);
  for (const body of [
    command('turn.cancel'), command('mcp.toggle', { serverId: 's', enabled: 'true' }),
    command('mcp.oauth_callback', { serverId: 's', callbackUrl: 'https://evil.test/callback' }),
    command('turn.approval_decision', { approvalId: 'a', decision: 'unexpected' }, { turnId: 't' }),
    command('turn.question_answer', { questionId: 'q', answers: ['unexpected'] }, { turnId: 't' }),
    command('file.fetch', { requestId: 'r', path: 'a\u0000b' }),
  ]) assert.equal((await handlePubsubCommand(request(body))).status, 400);
  assert.equal(messages.length, 0);
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'Bearer SECRET' });
  let result = await handlePubsubCommand(request(command()));
  assert.equal(result.status, 503);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|Bearer/);
  globalThis.fetch = async () => { throw new Error('SECRET'); };
  result = await handlePubsubCommand(request(command()));
  assert.equal(result.status, 503);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
});

test('existing MCP HTTP controls reuse host authorization and server workspace, and verify actual transport delivery', async (t) => {
  const { messages } = await setup(t);
  const controls = [
    [handleMcpOAuthStart, { serverId: 'server' }],
    [handleMcpOAuthRelay, { serverId: 'server', callbackUrl: 'http://127.0.0.1:12345/callback?code=auth-code&state=safe' }],
    [handleMcpToggle, { serverId: 'server', enabled: false }],
  ];
  for (const [handler, payload] of controls) {
    const make = (hostId) => ({ ...request({ ...payload, hostId, workspacePath: 'C:\\private' }), params: { sessionId: 'mine' } });
    assert.equal((await handler(make('other'))).status, 403);
    assert.equal((await handler(make('pc'))).status, 202);
    assert.equal(messages.at(-1).body.payload.workspacePath, 'C:\\safe-workspace');
    assert.match(messages.at(-1).url, /host%3Apc/);
  }
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'SECRET' });
  for (const [handler, payload] of controls) {
    const result = await handler({ ...request({ ...payload, hostId: 'pc' }), params: { sessionId: 'mine' } });
    assert.equal(result.status, 503);
    assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  }
});
