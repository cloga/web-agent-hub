import test from 'node:test';
import assert from 'node:assert/strict';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

function capturePublished(bridge) {
  const events = [];
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    events.push({ sessionId, type, turnId, payload });
    return true;
  };
  return events;
}

test('WebAgentHubBridge cloud + relayOnly mode sends zero POST /messages, skips disk scans, forwards options, emits enrichments, and replays RAM history on session.sync', async (t) => {
  const httpCalls = [];
  let runTurnCalls = [];
  let shouldThrow = false;

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'cloud-relay-host',
    hostToken: 'fixture-token',
    displayName: 'Cloud Relay Host',
    adapterType: 'cloud-agent',
    adapterLabel: 'Cloud Relay',
    workspaceMode: 'cloud',
    relayOnly: true,
    capabilities: {
      subModes: [{ id: 'research', label: 'Research', group: 'Analysis' }],
      supportsFileFetch: false,
      supportsRepoInit: false,
      supportsCitations: true,
      supportsExternalArtifacts: true,
      supportsNamedAgents: true,
      supportsContextFileUrls: true,
    },
    getModels: () => [
      { id: 'balanced', label: 'Balanced', group: 'Standard' },
      { id: 'deep', label: 'Deep', group: 'Reasoning' },
    ],
    getToolchains: null,
    fetchImpl: async (url, opts = {}) => {
      httpCalls.push({
        url: String(url),
        method: opts.method || 'GET',
        body: opts.body ? JSON.parse(opts.body) : null,
      });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    runner: {
      async runTurn(ctx) {
        runTurnCalls.push(ctx);
        if (shouldThrow) {
          throw new Error('Upstream cloud runner error');
        }
        ctx.onDelta?.('Cloud answer');
        return {
          text: 'Cloud answer with citations',
          effectiveModel: 'balanced',
          modelConfirmed: true,
          externalSessionId: ctx.externalSessionId || 'cloud-thread-99',
          citations: [
            { title: 'Policy Doc', url: 'https://docs.example.test/policy', source: 'Knowledge Base', label: '[1]' },
            { url: 'javascript:alert(1)' },
          ],
          externalArtifacts: [
            { title: 'Summary Brief', url: 'https://artifacts.example.test/brief', kind: 'document', badge: 'Ready' },
            { title: 'Blocked XSS', url: 'data:text/html,<script>x</script>' },
          ],
        };
      },
    },
  });
  t.after(() => bridge.stop());

  const events = capturePublished(bridge);

  // 1. Heartbeat carries adapterLabel, grouped models, and merged cloud/relay capabilities.
  await bridge.sendHeartbeat();
  const hbCall = httpCalls.find((c) => c.url.endsWith('/api/hosts/heartbeat'));
  assert.ok(hbCall);
  assert.equal(hbCall.body.adapterType, 'cloud-agent');
  assert.equal(hbCall.body.adapterLabel, 'Cloud Relay');
  assert.deepEqual(hbCall.body.models, [
    { id: 'balanced', label: 'Balanced', group: 'Standard' },
    { id: 'deep', label: 'Deep', group: 'Reasoning' },
  ]);
  assert.equal(hbCall.body.capabilities.workspaceMode, 'cloud');
  assert.equal(hbCall.body.capabilities.relayOnly, true);
  assert.equal(hbCall.body.capabilities.supportsCitations, true);
  assert.equal(hbCall.body.capabilities.supportsFileFetch, false);
  assert.deepEqual(hbCall.body.capabilities.subModes, [{ id: 'research', label: 'Research', group: 'Analysis' }]);

  // 2. Execute relay-only turn with virtual workspace & generic options.
  httpCalls.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sess-relay-1',
    turnId: 'turn-1',
    hostId: 'cloud-relay-host',
    payload: {
      prompt: 'Analyze the Q4 plan',
      model: 'balanced',
      workspacePath: 'virtual://nonexistent-local-path/should-not-touch-disk',
      subMode: 'research',
      namedAgentId: 'agent-analyst',
      timeZone: 'America/New_York',
      contextFileUrls: ['https://files.example.test/q4.pdf', 'javascript:evil()'],
      relayOnly: true,
      reportFailureToHub: true,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });

  // Zero message persistence or attachment upload HTTP calls!
  assert.equal(httpCalls.filter((c) => c.url.includes('/messages')).length, 0);
  assert.equal(httpCalls.filter((c) => c.url.includes('/attachments')).length, 0);

  assert.equal(runTurnCalls.length, 1);
  assert.equal(runTurnCalls[0].workspaceDir, 'virtual://nonexistent-local-path/should-not-touch-disk');
  assert.equal(runTurnCalls[0].subMode, 'research');
  assert.equal(runTurnCalls[0].namedAgentId, 'agent-analyst');
  assert.equal(runTurnCalls[0].timeZone, 'America/New_York');
  assert.deepEqual(runTurnCalls[0].contextFileUrls, ['https://files.example.test/q4.pdf']);
  assert.equal(runTurnCalls[0].relayOnly, true);

  const doneEvent = events.find((e) => e.type === 'turn.done' && e.turnId === 'turn-1');
  assert.ok(doneEvent);
  assert.equal(doneEvent.payload.relayOnly, true);
  assert.equal(doneEvent.payload.text, 'Cloud answer with citations');
  assert.equal(doneEvent.payload.messageId, 'm_turn-1_a');
  assert.equal(doneEvent.payload.externalSessionId, 'cloud-thread-99');
  assert.equal(doneEvent.payload.effectiveModel, 'balanced');
  assert.deepEqual(doneEvent.payload.citations, [
    { title: 'Policy Doc', url: 'https://docs.example.test/policy', source: 'Knowledge Base', label: '[1]' },
  ]);
  assert.deepEqual(doneEvent.payload.externalArtifacts, [
    { title: 'Summary Brief', url: 'https://artifacts.example.test/brief', kind: 'document', badge: 'Ready' },
  ]);

  // 3. Follow-up turn automatically reuses in-RAM externalSessionId continuity.
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sess-relay-1',
    turnId: 'turn-2',
    hostId: 'cloud-relay-host',
    payload: {
      prompt: 'Follow up question',
      relayOnly: true,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });
  assert.equal(runTurnCalls.length, 2);
  assert.equal(runTurnCalls[1].externalSessionId, 'cloud-thread-99');
  assert.equal(httpCalls.filter((c) => c.url.includes('/messages')).length, 0);

  // 4. session.sync replays RAM transcript via session.history with relayOnly: true.
  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-relay-1',
    hostId: 'cloud-relay-host',
    payload: { relayOnly: true },
  });
  const histEvent = events.find((e) => e.type === 'session.history');
  assert.ok(histEvent);
  assert.equal(histEvent.payload.relayOnly, true);
  assert.equal(histEvent.payload.dshSessionId, 'cloud-thread-99');
  assert.equal(histEvent.payload.messages.length, 4);
  assert.equal(histEvent.payload.messages[0].role, 'user');
  assert.equal(histEvent.payload.messages[0].content, 'Analyze the Q4 plan');
  assert.equal(histEvent.payload.messages[1].role, 'assistant');
  assert.equal(histEvent.payload.messages[1].citations.length, 1);
  assert.equal(histEvent.payload.messages[1].externalArtifacts.length, 1);

  // 5. Runner error emits turn.error with relayOnly: true and makes zero POST /messages calls.
  shouldThrow = true;
  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sess-relay-1',
    turnId: 'turn-3',
    hostId: 'cloud-relay-host',
    payload: {
      prompt: 'Trigger error',
      relayOnly: true,
      reportFailureToHub: true,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });
  const errEvent = events.find((e) => e.type === 'turn.error' && e.turnId === 'turn-3');
  assert.ok(errEvent);
  assert.equal(errEvent.payload.relayOnly, true);
  assert.match(errEvent.payload.message, /Upstream cloud runner error/);
  assert.equal(httpCalls.filter((c) => c.url.includes('/messages')).length, 0);

  // 6. file.fetch returns clean unsupported error without touching filesystem or cloud storage.
  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'file.fetch',
    sessionId: 'sess-relay-1',
    hostId: 'cloud-relay-host',
    payload: { requestId: 'req-1', path: '/etc/hosts' },
  });
  const fileReady = events.find((e) => e.type === 'file.ready');
  assert.ok(fileReady);
  assert.equal(fileReady.payload.requestId, 'req-1');
  assert.ok(typeof fileReady.payload.error === 'string' && fileReady.payload.error.length > 0);
  assert.equal(httpCalls.filter((c) => c.url.includes('/attachments')).length, 0);
});

test('WebAgentHubBridge normal (non-relayOnly) cloud turn forwards citations and externalArtifacts in POST /messages and turn.done', async (t) => {
  const persistedBodies = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'cloud-standard-host',
    hostToken: 'fixture-token',
    adapterType: 'cloud-agent',
    workspaceMode: 'none',
    getToolchains: null,
    fetchImpl: async (url, opts = {}) => {
      if (String(url).includes('/messages') && opts.method === 'POST') {
        persistedBodies.push(JSON.parse(opts.body));
        return { ok: true, status: 201, json: async () => ({ message: { turnId: 'turn-std-1', role: 'assistant' } }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    runner: {
      async runTurn() {
        return {
          text: 'Persisted answer',
          citations: [{ title: 'Ref 1', url: 'https://example.test/ref1' }],
          externalArtifacts: [{ title: 'Artifact 1', url: 'https://example.test/art1', kind: 'doc' }],
        };
      },
    },
  });
  t.after(() => bridge.stop());

  const events = capturePublished(bridge);
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sess-std-1',
    turnId: 'turn-std-1',
    hostId: 'cloud-standard-host',
    payload: {
      prompt: 'Normal cloud query',
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });

  assert.equal(persistedBodies.length, 1);
  assert.deepEqual(persistedBodies[0].citations, [{ title: 'Ref 1', url: 'https://example.test/ref1' }]);
  assert.deepEqual(persistedBodies[0].externalArtifacts, [{ title: 'Artifact 1', url: 'https://example.test/art1', kind: 'doc' }]);

  const done = events.find((e) => e.type === 'turn.done' && e.turnId === 'turn-std-1');
  assert.ok(done);
  assert.equal(done.payload.relayOnly, undefined);
  assert.deepEqual(done.payload.citations, [{ title: 'Ref 1', url: 'https://example.test/ref1' }]);
  assert.deepEqual(done.payload.externalArtifacts, [{ title: 'Artifact 1', url: 'https://example.test/art1', kind: 'doc' }]);
});

test('relayOnly bridge fails closed on _reportTurnFailure, _persistMessageWithRetry, and stale-turn reaping', async (t) => {
  const fetchCalls = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'cloud-relay-err-host',
    hostToken: 'fixture-token',
    adapterType: 'cloud-agent',
    workspaceMode: 'cloud',
    relayOnly: true,
    getToolchains: null,
    fetchImpl: async (url, opts = {}) => {
      fetchCalls.push({ url: String(url), method: opts.method || 'GET', body: opts.body });
      return { ok: true, status: 200, json: async () => ({}) };
    },
    runner: { async runTurn() { return { text: 'unused' }; } },
  });
  t.after(() => bridge.stop());
  const events = capturePublished(bridge);

  await bridge._reportTurnFailure('sess-relay-err', 'turn-err-1', 'timeout', 'm1', '', { partialText: 'secret partial' });
  const persisted = await bridge._persistMessageWithRetry('sess-relay-err', { role: 'assistant', content: 'secret' });
  assert.equal(persisted, null);

  await bridge._reportUnstartedTurn({
    sessionId: 'sess-relay-err',
    turnId: 'turn-cap-1',
    payload: { prompt: 'hello', relayOnly: true, reportFailureToHub: true },
  }, 'capacity exceeded');

  bridge.activeTurns.set('turn-stale-1', {
    sessionId: 'sess-relay-err',
    turnId: 'turn-stale-1',
    startedAt: Date.now() - 999999,
    lastActivityAt: Date.now() - 999999,
    activityState: { relayOnly: true, toolCalls: new Map() },
    getPartialText: () => 'partial secret text',
    getExternalSessionId: () => 'ext-stale-1',
    cancel: () => {},
  });
  bridge.staleTurnIdleMs = 1000;
  bridge.reapStaleTurns();

  assert.equal(fetchCalls.filter((c) => c.url.includes('/messages')).length, 0);
  const reapedErr = events.find((e) => e.type === 'turn.error' && e.turnId === 'turn-stale-1');
  assert.ok(reapedErr);
  assert.equal(reapedErr.payload.relayOnly, true);
  assert.equal(bridge._relayHistory.get('sess-relay-err').length, 2);
});
