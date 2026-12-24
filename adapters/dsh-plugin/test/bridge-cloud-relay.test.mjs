import test from 'node:test';
import assert from 'node:assert/strict';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { parseBooleanEnvFlag, resolveAdapterRelayOnly } from '../../shared/bridge/relay.mjs';
import { startRuntime } from '../src/runtime.mjs';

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

test('parseBooleanEnvFlag and resolveAdapterRelayOnly honor explicit > config > specific env > global env precedence', () => {
  assert.equal(parseBooleanEnvFlag('1'), true);
  assert.equal(parseBooleanEnvFlag('TRUE'), true);
  assert.equal(parseBooleanEnvFlag('yes'), true);
  assert.equal(parseBooleanEnvFlag('on'), true);
  assert.equal(parseBooleanEnvFlag('0'), false);
  assert.equal(parseBooleanEnvFlag('false'), false);
  assert.equal(parseBooleanEnvFlag('off'), false);
  assert.equal(parseBooleanEnvFlag(''), null);
  assert.equal(parseBooleanEnvFlag('maybe'), null);

  assert.equal(resolveAdapterRelayOnly({ env: { WEB_AGENT_HUB_RELAY_ONLY: '1' }, specificKey: 'DSH_HUB_RELAY_ONLY' }), true);
  assert.equal(
    resolveAdapterRelayOnly({
      env: { WEB_AGENT_HUB_RELAY_ONLY: '1', DSH_HUB_RELAY_ONLY: '0' },
      specificKey: 'DSH_HUB_RELAY_ONLY',
    }),
    false,
  );
  assert.equal(
    resolveAdapterRelayOnly({
      configValue: true,
      env: { DSH_HUB_RELAY_ONLY: '0' },
      specificKey: 'DSH_HUB_RELAY_ONLY',
    }),
    true,
  );
  assert.equal(
    resolveAdapterRelayOnly({
      explicit: false,
      configValue: true,
      env: { DSH_HUB_RELAY_ONLY: '1' },
      specificKey: 'DSH_HUB_RELAY_ONLY',
    }),
    false,
  );
});

test('per-session relayOnly on a normal local bridge blocks file.fetch, _reportTurnFailure, and _persistMessageWithRetry without affecting local workspace', async (t) => {
  const httpCalls = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'local-mixed-host',
    hostToken: 'fixture-token',
    adapterType: 'dsh',
    relayOnly: false,
    getToolchains: null,
    fetchImpl: async (url, opts = {}) => {
      httpCalls.push({ url: String(url), method: opts.method || 'GET', body: opts.body });
      return { ok: true, status: 200, json: async () => ({}) };
    },
    runner: {
      async runTurn() {
        return { text: 'Local relay reply', externalSessionId: 'local-ext-1' };
      },
    },
  });
  t.after(() => bridge.stop());
  const events = capturePublished(bridge);

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sess-per-relay',
    turnId: 'turn-per-1',
    hostId: 'local-mixed-host',
    payload: {
      prompt: 'Private local question',
      relayOnly: true,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });

  // Subsequent file.fetch (even without payload.relayOnly) must fail closed and never upload to cloud storage.
  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'file.fetch',
    sessionId: 'sess-per-relay',
    hostId: 'local-mixed-host',
    payload: { requestId: 'req-per-1', path: '/tmp/secret.txt' },
  });
  const fileReady = events.find((e) => e.type === 'file.ready' && e.payload.requestId === 'req-per-1');
  assert.ok(fileReady);
  assert.match(fileReady.payload.error, /relay-only/i);

  // Subsequent peer-send slash command on a relay session must never call cloud /peer-send or /messages.
  events.length = 0;
  await bridge._handlePeerSendCommand(
    { sessionId: 'sess-per-relay', turnId: 'turn-peer-1', payload: { relayOnly: true } },
    'sess-other',
    'secret cross-session message',
  );
  const peerDone = events.find((e) => e.type === 'turn.done' && e.turnId === 'turn-peer-1');
  assert.ok(peerDone);
  assert.equal(peerDone.payload.relayOnly, true);
  assert.match(peerDone.payload.text, /Pure Relay/);
  assert.equal(httpCalls.filter((c) => c.url.includes('/peer-send')).length, 0);

  // Subsequent error reporting & persistence for the same session must also skip POST /messages.
  await bridge._reportTurnFailure('sess-per-relay', 'turn-per-2', 'boom', 'm1', '', { partialText: 'secret' });
  const persisted = await bridge._persistMessageWithRetry('sess-per-relay', { role: 'assistant', content: 'secret' });
  assert.equal(persisted, null);
  assert.equal(httpCalls.filter((c) => c.url.includes('/messages') || c.url.includes('/attachments')).length, 0);
});

test('local workspace relayOnly bridge preserves workspaceMode=local and replays native local history over session.sync without cloud writes', async (t) => {
  const httpCalls = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'local-relay-host',
    hostToken: 'fixture-token',
    adapterType: 'dsh',
    relayOnly: true,
    getToolchains: null,
    readSessionHistory: async (dshSessionId, hubSessionId) => [
      { messageId: 'nat-1', role: 'user', content: `Local history for ${dshSessionId || hubSessionId}` },
      { messageId: 'nat-2', role: 'assistant', content: 'Local answer from disk' },
    ],
    fetchImpl: async (url, opts = {}) => {
      httpCalls.push({ url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({}) };
    },
    runner: { async runTurn() { return { text: 'ok' }; } },
  });
  t.after(() => bridge.stop());
  const events = capturePublished(bridge);

  await bridge.sendHeartbeat();
  const hb = httpCalls.find((c) => c.url.includes('/api/hosts/heartbeat'));
  assert.ok(hb);
  assert.equal(hb.body.capabilities.relayOnly, true);
  assert.equal(bridge.workspaceMode, 'local');

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-local-native-1',
    hostId: 'local-relay-host',
    payload: { dshSessionId: 'dsh-existing-42', relayOnly: true },
  });

  const hist = events.find((e) => e.type === 'session.history' && e.sessionId === 'sess-local-native-1');
  assert.ok(hist);
  assert.equal(hist.payload.relayOnly, true);
  assert.equal(hist.payload.dshSessionId, 'dsh-existing-42');
  assert.equal(hist.payload.messages.length, 2);
  assert.equal(hist.payload.messages[0].content, 'Local history for dsh-existing-42');
  assert.equal(hist.payload.messages[0].relayOnly, true);

  // Even when dshSessionId is empty (e.g. copilot-worker mapping hubSessionId -> native session after restart),
  // local relay sync must still call readSessionHistory('', hubSessionId) to replay disk history.
  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-local-mapped-only',
    hostId: 'local-relay-host',
    payload: { dshSessionId: '', relayOnly: true },
  });
  const mappedHist = events.find((e) => e.type === 'session.history' && e.sessionId === 'sess-local-mapped-only');
  assert.ok(mappedHist);
  assert.equal(mappedHist.payload.messages.length, 2);
  assert.equal(mappedHist.payload.messages[0].content, 'Local history for sess-local-mapped-only');
  assert.equal(httpCalls.filter((c) => c.url.includes('/messages')).length, 0);
});

test('local workspace relayOnly bridge merges pre-restart native history with post-restart in-memory relay turns', async (t) => {
  const diskHistory = [
    { messageId: 'nat-1', role: 'user', content: '继续', createdAt: '2026-12-23T06:00:00.000Z' },
    { messageId: 'nat-2', role: 'assistant', content: 'Pre-restart answer 1', createdAt: '2026-12-23T06:01:00.000Z' },
    { messageId: 'nat-3', role: 'user', content: 'Older turn before restart', createdAt: '2026-12-23T07:27:00.000Z' },
    { messageId: 'nat-4', role: 'assistant', content: 'Pre-restart answer 2', createdAt: '2026-12-23T07:35:00.000Z' },
    { messageId: 'nat-5', role: 'user', content: '继续', createdAt: '2026-12-23T07:55:54.000Z' },
    { messageId: 'nat-6', role: 'assistant', content: 'Post-restart answer', createdAt: '2026-12-23T07:56:26.000Z' },
  ];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'local-relay-host',
    hostToken: 'fixture-token',
    adapterType: 'copilot-cli',
    relayOnly: true,
    workspacesMap: { owner: process.cwd() },
    getToolchains: null,
    readSessionHistory: async () => diskHistory,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    runner: {
      async runTurn() {
        return { text: 'Post-restart answer', effectiveModel: 'gemini-4-neon', modelConfirmed: true };
      },
    },
  });
  t.after(() => bridge.stop());
  const events = capturePublished(bridge);

  // Simulate 1 new turn arriving after a host restart (populates _relayHistory with only the post-restart turn).
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sess-restarted-relay',
    turnId: 't-after-restart',
    hostId: 'local-relay-host',
    payload: {
      prompt: '继续',
      relayOnly: true,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });
  for (let i = 0; i < 40 && !events.some((e) => e.type === 'turn.done' && e.turnId === 't-after-restart'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(events.some((e) => e.type === 'turn.done' && e.turnId === 't-after-restart'));

  // Also record a not-yet-flushed user message to verify unmatched relay entries are preserved at the tail.
  bridge._recordRelayMessage('sess-restarted-relay', {
    messageId: 'm_inflight_u',
    turnId: 't-inflight',
    role: 'user',
    content: 'In-flight prompt not yet on disk',
    createdAt: '2026-12-23T07:57:00.000Z',
  });

  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-restarted-relay',
    hostId: 'local-relay-host',
    payload: { dshSessionId: '', relayOnly: true },
  });

  const hist = events.find((e) => e.type === 'session.history' && e.sessionId === 'sess-restarted-relay');
  assert.ok(hist);
  const msgs = hist.payload.messages;
  assert.equal(msgs.length, 7);
  assert.deepEqual(
    msgs.map((m) => [m.role, m.content]),
    [
      ['user', '继续'],
      ['assistant', 'Pre-restart answer 1'],
      ['user', 'Older turn before restart'],
      ['assistant', 'Pre-restart answer 2'],
      ['user', '继续'],
      ['assistant', 'Post-restart answer'],
      ['user', 'In-flight prompt not yet on disk'],
    ],
  );
  // Right-to-left dedup binds the post-restart turnId/model metadata to the NEWEST "继续" (index 4/5), not index 0.
  assert.equal(msgs[0].turnId, undefined);
  assert.equal(msgs[4].turnId, 't-after-restart');
  assert.equal(msgs[5].turnId, 't-after-restart');
  assert.equal(msgs[5].effectiveModel, 'gemini-4-neon');
  assert.equal(msgs[6].messageId, 'm_inflight_u');
  assert.ok(msgs.every((m) => m.relayOnly === true));
});

test('mergeRelayAndNativeHistory deduplicates multi-segment live assistant replies and redacted native copies', async (t) => {
  const finalSummary = 'Implemented the fix in worktree task-8356029-inline-explain-notifications and verified all unit tests pass cleanly.';
  const redactedNative = 'Implemented the fix in worktree ta[REDACTED] and verified all unit tests pass cleanly.';
  const liveMultiSegment = `Let me inspect the repository first.\n\n${finalSummary}`;
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'local-dedup-host',
    hostToken: 'fixture-token',
    adapterType: 'copilot-cli',
    relayOnly: true,
    getToolchains: null,
    readSessionHistory: async () => [
      { messageId: 'copilot_hist_0', role: 'user', content: 'Fix the issue', createdAt: '2026-04-20T00:00:01Z' },
      { messageId: 'copilot_hist_1', role: 'assistant', content: redactedNative, createdAt: '2026-04-20T00:00:30Z' },
    ],
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    runner: {
      async runTurn() {
        return { text: liveMultiSegment, externalSessionId: 'ext-dedup-1' };
      },
    },
  });
  t.after(() => bridge.stop());
  const events = capturePublished(bridge);

  bridge._recordRelayMessage('sess-dedup-1', {
    messageId: 'relay_user_1',
    turnId: 't-1',
    role: 'user',
    content: 'Fix the issue',
    createdAt: '2026-04-20T00:00:01Z',
  });
  bridge._recordRelayMessage('sess-dedup-1', {
    messageId: 'relay_asst_1',
    turnId: 't-1',
    role: 'assistant',
    content: liveMultiSegment,
    createdAt: '2026-04-20T00:00:30Z',
    durationMs: 205000,
    toolEvents: [{ toolName: 'powershell', phase: 'done' }],
  });

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-dedup-1',
    hostId: 'local-dedup-host',
    payload: { dshSessionId: 'ext-dedup-1', relayOnly: true },
  });

  const hist = events.find((e) => e.type === 'session.history' && e.sessionId === 'sess-dedup-1');
  assert.ok(hist);
  assert.equal(hist.payload.messages.length, 2);
  assert.equal(hist.payload.messages[1].content, liveMultiSegment);
  assert.equal(hist.payload.messages[1].durationMs, 205000);
  assert.equal(hist.payload.messages[1].toolEvents.length, 1);
});

test('mergeRelayAndNativeHistory matches prefix-truncated (>3000 chars) native messages and keeps chronological order', async (t) => {
  const longPrompt = `Analyze migration discrepancy: ${'P'.repeat(3200)}`;
  const longReply = `1. Root cause analysis:\n${'A'.repeat(3100)}\n2. Full summary table:\n${'B'.repeat(800)}`;
  const truncatedPrompt = longPrompt.slice(0, 3000);
  const truncatedReply = longReply.slice(0, 3000);
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'local-trunc-host',
    hostToken: 'fixture-token',
    adapterType: 'copilot-cli',
    relayOnly: true,
    getToolchains: null,
    readSessionHistory: async () => [
      { messageId: 'copilot_hist_0', role: 'user', content: truncatedPrompt, contentTruncated: true, createdAt: '2026-04-20T00:00:01Z' },
      { messageId: 'copilot_hist_1', role: 'assistant', content: truncatedReply, contentTruncated: true, createdAt: '2026-04-20T00:03:00Z' },
      { messageId: 'copilot_hist_2', role: 'user', content: 'Archive them all', createdAt: '2026-04-20T00:05:00Z' },
      { messageId: 'copilot_hist_3', role: 'assistant', content: 'All 27 items archived.', createdAt: '2026-04-20T00:11:00Z' },
    ],
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    runner: { async runTurn() { return { text: 'ok', externalSessionId: 'ext-trunc-1' }; } },
  });
  t.after(() => bridge.stop());
  const events = capturePublished(bridge);

  bridge._recordRelayMessage('sess-trunc-1', {
    messageId: 'relay_user_1', turnId: 't-1', role: 'user', content: longPrompt, createdAt: '2026-04-20T00:00:01Z',
  });
  bridge._recordRelayMessage('sess-trunc-1', {
    messageId: 'relay_asst_1', turnId: 't-1', role: 'assistant', content: longReply, createdAt: '2026-04-20T00:03:00Z',
    durationMs: 179000, toolEvents: [{ toolName: 'powershell', phase: 'done' }],
  });
  // Unmatched older relay note must still be placed chronologically before Turn 2, never appended at the tail.
  bridge._recordRelayMessage('sess-trunc-1', {
    messageId: 'relay_sys_old', turnId: 't-1-note', role: 'system', content: 'Transient warning between turns', createdAt: '2026-04-20T00:04:00Z',
  });
  bridge._recordRelayMessage('sess-trunc-1', {
    messageId: 'relay_user_2', turnId: 't-2', role: 'user', content: 'Archive them all', createdAt: '2026-04-20T00:05:00Z',
  });
  bridge._recordRelayMessage('sess-trunc-1', {
    messageId: 'relay_asst_2', turnId: 't-2', role: 'assistant', content: 'All 27 items archived.', createdAt: '2026-04-20T00:11:00Z',
    durationMs: 383000,
  });

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-trunc-1',
    hostId: 'local-trunc-host',
    payload: { dshSessionId: 'ext-trunc-1', relayOnly: true },
  });

  const hist = events.find((e) => e.type === 'session.history' && e.sessionId === 'sess-trunc-1');
  assert.ok(hist);
  const msgs = hist.payload.messages;
  assert.equal(msgs.length, 5, 'must conserve exact count with zero duplicates');
  assert.equal(msgs[0].content, longPrompt);
  assert.equal(msgs[0].contentTruncated, undefined);
  assert.equal(msgs[1].content, longReply);
  assert.equal(msgs[1].contentTruncated, undefined);
  assert.equal(msgs[1].durationMs, 179000);
  assert.equal(msgs[2].messageId, 'relay_sys_old', 'unmatched older entry must stay before Turn 2');
  assert.equal(msgs[3].content, 'Archive them all');
  assert.equal(msgs[4].content, 'All 27 items archived.');
});

test('local workspace relayOnly bridge re-reads live relay state after async readSessionHistory and honors stopped/draining guards', async (t) => {
  let readCalls = 0;
  let resolveRead;
  let markReadStarted;
  let readStarted = new Promise((resolve) => { markReadStarted = resolve; });
  const nextReadGate = () => { readStarted = new Promise((resolve) => { markReadStarted = resolve; }); };
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'local-relay-async-host',
    hostToken: 'fixture-token',
    adapterType: 'copilot-cli',
    relayOnly: true,
    workspacesMap: { owner: process.cwd() },
    getToolchains: null,
    readSessionHistory: () => {
      readCalls += 1;
      const p = new Promise((resolve) => { resolveRead = resolve; });
      markReadStarted();
      return p;
    },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    runner: { async runTurn() { return { text: 'ok' }; } },
  });
  t.after(() => bridge.stop());
  const events = capturePublished(bridge);

  bridge._recordRelayMessage('sess-async-relay', {
    messageId: 'm_t1_a',
    turnId: 't1',
    role: 'assistant',
    content: 'First reply',
    createdAt: '2026-12-23T08:00:00.000Z',
  });

  // Start two concurrent syncs to verify single-flight coalescing while worker read is in flight.
  const sync1 = bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-async-relay',
    hostId: 'local-relay-async-host',
    payload: { dshSessionId: 'ext-1', relayOnly: true },
  });
  const sync2 = bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-async-relay',
    hostId: 'local-relay-async-host',
    payload: { dshSessionId: 'ext-1', relayOnly: true },
  });
  await readStarted;

  // While async readSessionHistory is pending, turn t2 finishes and updates relay history + session id.
  bridge._relaySessionIds.set('sess-async-relay', 'ext-2');
  bridge._recordRelayMessage('sess-async-relay', {
    messageId: 'm_t2_a',
    turnId: 't2',
    role: 'assistant',
    content: 'Second reply from SDK',
    effectiveModel: 'gpt-5',
    createdAt: '2026-12-23T08:01:00.000Z',
  });

  resolveRead([
    { messageId: 'ev-a1', role: 'assistant', content: 'First reply', createdAt: '2026-12-23T08:00:00.000Z' },
    { messageId: 'ev-a2', role: 'assistant', content: 'Second reply from SDK', createdAt: '2026-12-23T08:01:00.000Z' },
  ]);
  await Promise.all([sync1, sync2]);

  assert.equal(readCalls, 1, 'concurrent relay session.sync reads must coalesce via _syncHistoryInFlight');
  const hist = events.find((e) => e.type === 'session.history' && e.sessionId === 'sess-async-relay');
  assert.ok(hist);
  assert.equal(hist.payload.dshSessionId, 'ext-2');
  assert.equal(hist.payload.messages.length, 2);
  assert.equal(hist.payload.messages[1].turnId, 't2');
  assert.equal(hist.payload.messages[1].effectiveModel, 'gpt-5');

  // Reverse timing: disk read returns empty while a new relay turn arrived mid-await -> never drop latest relay turn.
  events.length = 0;
  nextReadGate();
  const syncEmpty = bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-async-relay',
    hostId: 'local-relay-async-host',
    payload: { dshSessionId: 'ext-2', relayOnly: true },
  });
  await readStarted;
  bridge._recordRelayMessage('sess-async-relay', {
    messageId: 'm_t3_a',
    turnId: 't3',
    role: 'assistant',
    content: 'Not yet flushed reply',
    createdAt: '2026-12-23T08:02:00.000Z',
  });
  resolveRead([]);
  await syncEmpty;
  const histEmpty = events.find((e) => e.type === 'session.history' && e.sessionId === 'sess-async-relay');
  assert.ok(histEmpty);
  assert.equal(histEmpty.payload.messages.at(-1).messageId, 'm_t3_a');

  // Post-await draining and stopped guards suppress session.history and session.queue.updated.
  bridge._getRelayQueueState('sess-async-relay', { create: true }).version = 1;
  events.length = 0;
  nextReadGate();
  const syncDrain = bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-async-relay',
    hostId: 'local-relay-async-host',
    payload: { dshSessionId: 'ext-2', relayOnly: true },
  });
  await readStarted;
  bridge.draining = true;
  resolveRead([{ messageId: 'ev-a1', role: 'assistant', content: 'First reply' }]);
  await syncDrain;
  assert.equal(events.some((e) => e.type === 'session.history' || e.type === 'session.queue.updated'), false);

  bridge.draining = false;
  events.length = 0;
  nextReadGate();
  const syncStopped = bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-async-relay',
    hostId: 'local-relay-async-host',
    payload: { dshSessionId: 'ext-2', relayOnly: true },
  });
  await readStarted;
  bridge.stopped = true;
  resolveRead([{ messageId: 'ev-a1', role: 'assistant', content: 'First reply' }]);
  await syncStopped;
  assert.equal(events.some((e) => e.type === 'session.history' || e.type === 'session.queue.updated'), false);
});

test('relayOnly bridge supports host-side in-memory turn queue (enqueue, edit, lock, reorder, delete, auto-drain, sync) with zero cloud persistence', async (t) => {
  const httpCalls = [];
  const executedPrompts = [];
  let releaseFirstTurn;
  const firstTurnStarted = new Promise((resolve) => {
    releaseFirstTurn = resolve;
  });
  let finishFirstTurn;
  const firstTurnGate = new Promise((resolve) => {
    finishFirstTurn = resolve;
  });

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'relay-queue-host',
    hostToken: 'fixture-token',
    adapterType: 'cloud-assistant',
    workspaceMode: 'cloud',
    relayOnly: true,
    getToolchains: null,
    fetchImpl: async (url, opts = {}) => {
      httpCalls.push({ url: String(url), method: opts.method || 'GET' });
      return { ok: true, status: 200, json: async () => ({}) };
    },
    runner: {
      async runTurn(opts) {
        executedPrompts.push({ prompt: opts.prompt, subMode: opts.subMode, model: opts.model });
        if (opts.prompt === 'First running turn') {
          releaseFirstTurn();
          await firstTurnGate;
        }
        return { text: `Reply: ${opts.prompt}` };
      },
    },
  });
  t.after(() => bridge.stop());
  const events = capturePublished(bridge);

  // Start first turn (stays running behind firstTurnGate).
  const firstPromise = bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sess-rq-1',
    turnId: 'turn-rq-1',
    hostId: 'relay-queue-host',
    payload: { prompt: 'First running turn', relayOnly: true },
  }, { fromHub: true });
  await firstTurnStarted;

  // Enqueue two turns while first is running (+ duplicate clientItemId should be idempotent).
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'POST', itemId: 'q1', turnId: 't_q1', clientItemId: 'cid-1', prompt: 'Second task', subMode: 'tasks', model: 'balanced', relayOnly: true },
  }, { fromHub: true });
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'POST', itemId: 'q1-dup', turnId: 't_q1_dup', clientItemId: 'cid-1', prompt: 'Second task', relayOnly: true },
  }, { fromHub: true });
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'POST', itemId: 'q2', turnId: 't_q2', clientItemId: 'cid-2', prompt: 'Third task', subMode: 'code', relayOnly: true },
  }, { fromHub: true });

  assert.equal(bridge._queuedTurnCount(), 2);
  const queueEvs = events.filter((e) => e.type === 'session.queue.updated');
  assert.ok(queueEvs.length >= 3);
  assert.equal(typeof queueEvs[0].payload.queueEpoch, 'string');
  assert.ok(queueEvs[0].payload.queueEpoch.length > 0);
  // First POST -> resync omitted; duplicate clientItemId POST -> resync: true
  assert.ok(!queueEvs[0].payload.resync);
  assert.equal(queueEvs[1].payload.resync, true);
  assert.equal(queueEvs[1].payload.queueVersion, queueEvs[0].payload.queueVersion);
  let lastQueueEv = queueEvs.at(-1);
  assert.ok(lastQueueEv);
  assert.deepEqual(lastQueueEv.payload.queuedTurns.map((it) => it.id), ['q1', 'q2']);

  // Explicit GET emits resync: true with the same queueEpoch.
  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'GET', relayOnly: true },
  }, { fromHub: true });
  const getEv = events.find((e) => e.type === 'session.queue.updated');
  assert.ok(getEv);
  assert.equal(getEv.payload.resync, true);
  assert.equal(getEv.payload.queueEpoch, queueEvs[0].payload.queueEpoch);

  // A restarted bridge instance emits a distinct queueEpoch so clients never reject post-restart snapshots.
  const restartedBridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'relay-queue-host',
    hostToken: 'fixture-token',
    adapterType: 'cloud-assistant',
    workspaceMode: 'cloud',
    relayOnly: true,
    getToolchains: null,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    runner: { async runTurn() { return { text: 'ok' }; } },
  });
  t.after(() => restartedBridge.stop());
  assert.notEqual(restartedBridge._getRelayQueueEpoch(), bridge._getRelayQueueEpoch());

  // Acquire edit lock on q1, edit prompt, and reorder q2 ahead of q1.
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'PATCH', itemId: 'q1', editLock: 'acquire', lockToken: 'lock-a', relayOnly: true },
  }, { fromHub: true });
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'PATCH', itemId: 'q1', prompt: 'Second task edited', editLock: 'release', lockToken: 'lock-a', relayOnly: true },
  }, { fromHub: true });
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'PATCH', itemId: 'q2', targetIndex: 0, relayOnly: true },
  }, { fromHub: true });

  lastQueueEv = [...events].reverse().find((e) => e.type === 'session.queue.updated');
  assert.deepEqual(lastQueueEv.payload.queuedTurns.map((it) => ({ id: it.id, prompt: it.prompt })), [
    { id: 'q2', prompt: 'Third task' },
    { id: 'q1', prompt: 'Second task edited' },
  ]);
  assert.equal(lastQueueEv.payload.queueCollapsed, false);

  // Toggling queueCollapsed via PATCH updates and broadcasts queueCollapsed, and session.sync replays it.
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'PATCH', queueCollapsed: true, relayOnly: true },
  }, { fromHub: true });
  lastQueueEv = [...events].reverse().find((e) => e.type === 'session.queue.updated');
  assert.equal(lastQueueEv.payload.queueCollapsed, true);

  // session.sync must replay queue snapshot alongside history.
  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { relayOnly: true },
  }, { fromHub: true });
  assert.ok(events.some((e) => e.type === 'session.queue.updated' && e.payload.queuedTurns.length === 2 && e.payload.queueCollapsed === true));

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'PATCH', queueCollapsed: false, relayOnly: true },
  }, { fromHub: true });
  lastQueueEv = [...events].reverse().find((e) => e.type === 'session.queue.updated');
  assert.equal(lastQueueEv.payload.queueCollapsed, false);

  // Delete q2, leaving only edited q1, then finish first turn -> q1 must auto-drain and run!
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-rq-1',
    hostId: 'relay-queue-host',
    payload: { operation: 'DELETE', itemId: 'q2', relayOnly: true },
  }, { fromHub: true });
  assert.equal(bridge._queuedTurnCount(), 1);

  finishFirstTurn();
  await firstPromise;
  // Wait briefly for auto-drained turn to complete.
  for (let i = 0; i < 40 && executedPrompts.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(executedPrompts.length, 2);
  assert.equal(executedPrompts[1].prompt, 'Second task edited');
  assert.equal(executedPrompts[1].subMode, 'tasks');
  assert.equal(executedPrompts[1].model, 'balanced');
  assert.equal(bridge._queuedTurnCount(), 0);
  // Queued turn must emit session.message for the user prompt so Web UI renders the bubble on dequeue.
  assert.ok(events.some((e) => e.type === 'session.message' && e.payload.message?.role === 'user' && e.payload.message?.content === 'Second task edited'));
  assert.ok(events.some((e) => e.type === 'turn.done' && e.payload.text === 'Reply: Second task edited'));
  // Zero cloud storage persistence calls.
  assert.equal(httpCalls.filter((c) => c.url.includes('/messages') || c.url.includes('/queue')).length, 0);
});

test('DSH startRuntime enables relayOnly from DSH_HUB_RELAY_ONLY, WEB_AGENT_HUB_RELAY_ONLY, or config.relayOnly', async (t) => {
  const makeCtx = () => ({
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on: () => () => {},
    get: () => null,
  });
  class NoopWebSocket {
    constructor() { this.readyState = 1; }
    addEventListener() {}
    send() {}
    close() {}
  }
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ url: 'wss://example.test/ws' }) });

  const rtEnv = startRuntime(makeCtx(), {
    hubUrl: 'https://hub.example.test',
    hostId: 'dsh-relay-env',
    hostToken: 'tok',
    env: { DSH_HUB_RELAY_ONLY: '1' },
    fetchImpl,
    WebSocketImpl: NoopWebSocket,
  });
  const rtOverrideOff = startRuntime(makeCtx(), {
    hubUrl: 'https://hub.example.test',
    hostId: 'dsh-relay-off',
    hostToken: 'tok',
    env: { WEB_AGENT_HUB_RELAY_ONLY: '1', DSH_HUB_RELAY_ONLY: '0' },
    fetchImpl,
    WebSocketImpl: NoopWebSocket,
  });
  const rtConfig = startRuntime(makeCtx(), {
    hubUrl: 'https://hub.example.test',
    hostId: 'dsh-relay-cfg',
    hostToken: 'tok',
    config: { relayOnly: true, env: { DSH_HUB_RELAY_ONLY: '0' } },
    fetchImpl,
    WebSocketImpl: NoopWebSocket,
  });
  t.after(async () => {
    await Promise.all([rtEnv.stop(), rtOverrideOff.stop(), rtConfig.stop()]);
  });

  assert.equal(rtEnv.bridge.relayOnly, true);
  assert.equal(rtEnv.bridge.workspaceMode, 'local');
  assert.equal(rtOverrideOff.bridge.relayOnly, false);
  assert.equal(rtConfig.bridge.relayOnly, true);
});

test('relayOnly bridge materializes inline image attachments locally with zero Hub HTTP fetches and preserves them across relay queue', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-relay-img-'));
  t.after(() => fs.rmSync(tmpWorkspace, { recursive: true, force: true }));

  const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const httpCalls = [];
  const runCalls = [];

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'relay-inline-img-host',
    hostToken: 'fixture-token',
    adapterType: 'copilot-cli',
    workspaceMode: 'local',
    relayOnly: true,
    workspacesMap: { owner: tmpWorkspace },
    getToolchains: null,
    fetchImpl: async (url, opts = {}) => {
      httpCalls.push({ url: String(url), method: opts.method || 'GET' });
      return { ok: true, status: 200, json: async () => ({}) };
    },
    runner: {
      async runTurn(opts) {
        runCalls.push(opts);
        return { text: 'Analyzed image', externalSessionId: 'ext-img-1' };
      },
    },
  });
  t.after(() => bridge.stop());
  const events = capturePublished(bridge);

  // 1. Direct relay turn with 1 valid inline image + 1 cloud URL attachment (cloud URL must be ignored, zero fetches).
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sess-img-1',
    turnId: 'turn-img-1',
    hostId: 'relay-inline-img-host',
    payload: {
      prompt: 'Describe this screenshot',
      relayOnly: true,
      workspacePath: tmpWorkspace,
      member: { memberId: 'owner', role: 'owner' },
      attachments: [
        { inline: true, filename: 'shot.png', mime: 'image/png', size: 68, dataBase64: tinyPngBase64 },
        { filename: 'leak.txt', mime: 'text/plain', url: 'https://hub.example.test/api/attachments/owner/leak' },
      ],
    },
  }, { fromHub: true });

  const storageOrAttachmentCalls = () => httpCalls.filter(
    (c) => c.url.includes('/attachments') || c.url.includes('/messages') || c.url.includes('/queue'),
  );
  assert.equal(storageOrAttachmentCalls().length, 0, 'relay inline image materialization must perform ZERO attachment/storage HTTP fetches');
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].attachments.length, 1);
  assert.equal(runCalls[0].attachments[0].mime, 'image/png');
  assert.ok(runCalls[0].attachments[0].data instanceof Uint8Array);
  assert.ok(runCalls[0].attachments[0].localPath && fs.existsSync(runCalls[0].attachments[0].localPath));
  assert.ok(runCalls[0].prompt.includes(runCalls[0].attachments[0].localPath));

  // 2. session.sync history carries metadata-only attachment summary (no dataBase64 bloat).
  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-img-1',
    hostId: 'relay-inline-img-host',
    payload: { relayOnly: true },
  }, { fromHub: true });
  const hist = events.find((e) => e.type === 'session.history');
  assert.ok(hist);
  assert.equal(hist.payload.messages[0].attachments.length, 1);
  assert.equal(hist.payload.messages[0].attachments[0].filename, 'shot.png');
  assert.equal(hist.payload.messages[0].attachments[0].dataBase64, undefined);

  // 3. Relay queue POST with image-only item (empty prompt) preserves inline bytes on drain while keeping queue snapshot compact.
  events.length = 0;
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-img-1',
    hostId: 'relay-inline-img-host',
    payload: {
      operation: 'POST',
      itemId: 'q-img-1',
      turnId: 't-q-img-1',
      prompt: '',
      relayOnly: true,
      workspacePath: tmpWorkspace,
      member: { memberId: 'owner', role: 'owner' },
      attachments: [{ inline: true, filename: 'queued.png', mime: 'image/png', size: 68, dataBase64: tinyPngBase64 }],
    },
  }, { fromHub: true });
  for (let i = 0; i < 40 && runCalls.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(runCalls.length, 2);
  assert.equal(runCalls[1].attachments.length, 1);
  assert.equal(runCalls[1].attachments[0].filename, 'queued.png');
  assert.ok(fs.existsSync(runCalls[1].attachments[0].localPath));
  const queueEv = events.find((e) => e.type === 'session.queue.updated' && e.payload.queuedTurns.length === 1);
  assert.ok(queueEv);
  assert.equal(queueEv.payload.queuedTurns[0].attachments[0].filename, 'queued.png');
  assert.equal(queueEv.payload.queuedTurns[0].attachments[0].dataBase64, undefined);
  assert.equal(storageOrAttachmentCalls().length, 0);
});

test('relayOnly bridge publishes monotonic timestamp-seeded queueVersion that survives host restart and includes editLock', async (t) => {
  let releaseTurn;
  const turnGate = new Promise((resolve) => { releaseTurn = resolve; });
  let markStarted;
  const turnStarted = new Promise((resolve) => { markStarted = resolve; });

  const makeBridge = () => new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'relay-restart-queue-host',
    hostToken: 'fixture-token',
    adapterType: 'cloud-assistant',
    workspaceMode: 'cloud',
    relayOnly: true,
    getToolchains: null,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    runner: {
      async runTurn() {
        markStarted();
        await turnGate;
        return { text: 'done' };
      },
    },
  });

  // Simulate a restarted host where in-memory _relayQueues starts fresh while browser already saw legacy version 5.
  const bridge = makeBridge();
  t.after(() => { releaseTurn(); bridge.stop(); });
  const events = capturePublished(bridge);

  const runPromise = bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 'sess-restart-q',
    turnId: 't-active-1',
    hostId: 'relay-restart-queue-host',
    payload: { prompt: 'Long running turn', relayOnly: true },
  }, { fromHub: true });
  await turnStarted;

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-restart-q',
    hostId: 'relay-restart-queue-host',
    payload: { operation: 'POST', itemId: 'q-after-restart', turnId: 't-q-after', prompt: 'Queued after restart', relayOnly: true },
  }, { fromHub: true });
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.queue.command',
    sessionId: 'sess-restart-q',
    hostId: 'relay-restart-queue-host',
    payload: { operation: 'PATCH', itemId: 'q-after-restart', editLock: 'acquire', lockToken: 'tok-1', relayOnly: true },
  }, { fromHub: true });

  const snapshots = events.filter((e) => e.type === 'session.queue.updated').map((e) => e.payload);
  assert.ok(snapshots.length >= 2);
  assert.ok(snapshots[0].queueVersion > 1_000_000_000_000, 'queueVersion must be timestamp-seeded to exceed pre-restart browser revisions');
  assert.ok(snapshots[1].queueVersion > snapshots[0].queueVersion, 'subsequent mutations must remain strictly monotonic');
  assert.equal(snapshots[1].editLock?.lockToken, 'tok-1');
  assert.equal(snapshots[1].queueEditLock?.lockToken, 'tok-1');

  releaseTurn();
  await runPromise;
});

test('relayOnly bridge emits and replays reasoningMeta across turn.done and native history merge (Copilot auto model + DSH configured model)', async (t) => {
  const events = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'relay-prov-host',
    hostToken: 'tok-prov',
    displayName: '公司台式机 · DESKTOP',
    adapterType: 'copilot-cli',
    relayOnly: true,
    workspaceMode: 'local',
    workspacesMap: { owner: process.cwd(), member: process.cwd() },
    getToolchains: null,
    readSessionHistory: async () => ([
      { messageId: 'native_u1', role: 'user', content: '你是什么模型?', createdAt: '2026-12-25T05:45:50Z' },
      { messageId: 'native_a1', role: 'assistant', content: '我由 Gemini 4 Neon 模型驱动。', createdAt: '2026-12-25T05:46:00Z' },
    ]),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    runner: {
      async runTurn(ctx) {
        ctx.onDelta('我由 Gemini 4 Neon 模型驱动。');
        return {
          text: '我由 Gemini 4 Neon 模型驱动。',
          externalSessionId: 'ext-prov-1',
          effectiveModel: 'gemini-4-neon',
          responseEvidence: { source: 'primary-assistant-response', model: 'gemini-4-neon' },
          telemetry: {
            durationMs: 8120,
            copilotAccount: 'cloga',
          },
        };
      },
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    events.push({ sessionId, type, turnId, payload });
  };

  // Owner turn with default auto model: reasoningMeta must include model evidence, auto effort, and node alias,
  // while omitting owner-only copilotAccount because Pure Relay broadcasts to the whole session group.
  await bridge._runTurn({
    sessionId: 'sess-prov',
    turnId: 'turn-prov-1',
    payload: {
      prompt: '你是什么模型?',
      relayOnly: true,
      member: { memberId: 'm1', role: 'owner', workspaceKey: 'owner' },
    },
  });

  const ownerDone = events.find((e) => e.type === 'turn.done' && e.turnId === 'turn-prov-1');
  assert.ok(ownerDone, 'turn.done should be published');
  assert.deepEqual(ownerDone.payload.reasoningMeta, {
    selectedMode: 'auto',
    requestedEffort: 'auto',
    durationMs: 8120,
    replyNodeAlias: '公司台式机 · DESKTOP',
    responseEvidence: { source: 'primary-assistant-response', model: 'gemini-4-neon' },
    toolCalls: 0,
    toolFailures: 0,
  });
  assert.equal(ownerDone.payload.reasoningMeta.copilotAccount, undefined);
  assert.equal(ownerDone.payload.turnTelemetry.copilotAccount, undefined);
  assert.ok(!JSON.stringify(ownerDone).includes('copilotAccount'), 'turn.done broadcast must not contain copilotAccount anywhere');
  assert.ok(!JSON.stringify(ownerDone).includes('cloga'), 'turn.done broadcast must not leak owner account handle');

  // session.sync merging native history with relay messages must preserve reasoningMeta and omit copilotAccount.
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'session.sync',
    sessionId: 'sess-prov',
    hostId: 'relay-prov-host',
    payload: { dshSessionId: 'ext-prov-1', relayOnly: true },
  }, { fromHub: true });

  const hist = events.find((e) => e.type === 'session.history' && e.sessionId === 'sess-prov');
  assert.ok(hist, 'session.history should be published');
  const mergedAsst = hist.payload.messages.find((m) => m.role === 'assistant');
  assert.deepEqual(mergedAsst?.reasoningMeta, ownerDone.payload.reasoningMeta);
  assert.equal(mergedAsst?.reasoningMeta?.copilotAccount, undefined);
  assert.ok(!JSON.stringify(hist).includes('copilotAccount'), 'session.history broadcast must not contain copilotAccount anywhere');
  assert.ok(!JSON.stringify(hist).includes('cloga'), 'session.history broadcast must not leak owner account handle');

  // ACP-style Copilot turn (configuredModel without responseEvidence) + explicit effort.
  const acpEvents = [];
  const acpBridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'relay-acp-host',
    hostToken: 'tok-acp',
    displayName: 'ACP Node',
    adapterType: 'copilot-cli',
    relayOnly: true,
    workspacesMap: { member: process.cwd() },
    getToolchains: null,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    runner: {
      async runTurn(ctx) {
        ctx.onDelta('ACP reply');
        return {
          text: 'ACP reply',
          effectiveModel: 'gemini-4-neon',
          configuredModel: 'gemini-4-neon',
          telemetry: { durationMs: 4100, copilotAccount: 'secret-owner' },
        };
      },
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => acpBridge.stop());
  acpBridge.publishToSession = (sessionId, type, turnId, payload) => {
    acpEvents.push({ sessionId, type, turnId, payload });
  };
  await acpBridge._runTurn({
    sessionId: 'sess-prov-acp',
    turnId: 'turn-prov-2',
    payload: {
      prompt: 'hello',
      reasoningEffort: 'high',
      relayOnly: true,
      member: { memberId: 'm2', role: 'member', workspaceKey: 'member' },
    },
  });
  const acpDone = acpEvents.find((e) => e.type === 'turn.done' && e.turnId === 'turn-prov-2');
  assert.equal(acpDone.payload.reasoningMeta.requestedEffort, 'high');
  assert.equal(acpDone.payload.reasoningMeta.selectedMode, undefined);
  assert.equal(acpDone.payload.reasoningMeta.copilotAccount, undefined);
  assert.equal(acpDone.payload.turnTelemetry.copilotAccount, undefined);
  assert.ok(!JSON.stringify(acpDone).includes('secret-owner'), 'ACP turn.done broadcast must not leak copilotAccount');
  assert.equal(acpDone.payload.reasoningMeta.configuredModel, 'gemini-4-neon');

  // DSH adapter parity: configuredModel + configuredEffort populate reasoningMeta in Pure Relay.
  const dshEvents = [];
  const dshBridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'relay-dsh-host',
    hostToken: 'tok-dsh',
    displayName: 'DSH Desktop Node',
    adapterType: 'dsh',
    relayOnly: true,
    workspacesMap: { owner: process.cwd() },
    getToolchains: null,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    runner: {
      async runTurn(ctx) {
        ctx.onDelta('DSH reply');
        return {
          text: 'DSH reply',
          configuredModel: 'anthropic/claude-opus-4-6',
          effectiveModel: 'anthropic/claude-opus-4-6',
          telemetry: { durationMs: 3200, configuredEffort: 'medium' },
        };
      },
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => dshBridge.stop());
  dshBridge.publishToSession = (sessionId, type, turnId, payload) => {
    dshEvents.push({ sessionId, type, turnId, payload });
  };
  await dshBridge._runTurn({
    sessionId: 'sess-dsh-prov',
    turnId: 'turn-dsh-1',
    payload: { prompt: 'hi', relayOnly: true, member: { memberId: 'm1', role: 'owner', workspaceKey: 'owner' } },
  });
  const dshDone = dshEvents.find((e) => e.type === 'turn.done');
  assert.equal(dshDone.payload.reasoningMeta.configuredModel, 'anthropic/claude-opus-4-6');
  assert.equal(dshDone.payload.reasoningMeta.configuredEffort, 'medium');
  assert.equal(dshDone.payload.reasoningMeta.selectedMode, 'auto');
  assert.equal(dshDone.payload.reasoningMeta.replyNodeAlias, 'DSH Desktop Node');

  // Cloud-persisted (non-relayOnly) turn.done broadcast must also strip copilotAccount from both
  // turnTelemetry and persisted reasoningMeta, while still forwarding copilotAccount in POST /messages.
  const persistedBodies = [];
  const cloudEvents = [];
  const cloudBridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'cloud-prov-host',
    hostToken: 'tok-cloud',
    displayName: 'Cloud Persisted Node',
    adapterType: 'copilot-cli',
    relayOnly: false,
    workspacesMap: { owner: process.cwd() },
    getToolchains: null,
    fetchImpl: async (url, opts = {}) => {
      if (String(url).includes('/messages') && opts.method === 'POST') {
        persistedBodies.push(JSON.parse(opts.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            message: {
              turnId: 'turn-cloud-1',
              role: 'assistant',
              requestedModel: 'auto',
              reasoningMeta: {
                selectedMode: 'auto',
                requestedEffort: 'auto',
                copilotAccount: 'persisted-owner',
                responseEvidence: { source: 'primary-assistant-response', model: 'gemini-4-neon' },
              },
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    runner: {
      async runTurn(ctx) {
        ctx.onDelta('Cloud reply');
        return {
          text: 'Cloud reply',
          effectiveModel: 'gemini-4-neon',
          responseEvidence: { source: 'primary-assistant-response', model: 'gemini-4-neon' },
          telemetry: { durationMs: 2500, copilotAccount: 'persisted-owner' },
        };
      },
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => cloudBridge.stop());
  cloudBridge.publishToSession = (sessionId, type, turnId, payload) => {
    cloudEvents.push({ sessionId, type, turnId, payload });
  };
  await cloudBridge._runTurn({
    sessionId: 'sess-cloud-prov',
    turnId: 'turn-cloud-1',
    payload: { prompt: 'hi', member: { memberId: 'm1', role: 'owner', workspaceKey: 'owner' } },
  });
  const cloudDone = cloudEvents.find((e) => e.type === 'turn.done' && e.turnId === 'turn-cloud-1');
  assert.ok(cloudDone, 'cloud-persisted turn.done should be published');
  assert.equal(persistedBodies[0]?.turnTelemetry?.copilotAccount, 'persisted-owner');
  assert.equal(cloudDone.payload.reasoningMeta?.responseEvidence?.model, 'gemini-4-neon');
  assert.equal(cloudDone.payload.reasoningMeta?.copilotAccount, undefined);
  assert.equal(cloudDone.payload.turnTelemetry?.copilotAccount, undefined);
  assert.ok(!JSON.stringify(cloudDone).includes('copilotAccount'), 'cloud-persisted turn.done broadcast must not contain copilotAccount');
  assert.ok(!JSON.stringify(cloudDone).includes('persisted-owner'), 'cloud-persisted turn.done broadcast must not leak owner handle');
});



