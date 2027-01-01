import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';

import { extractToolDetail, sanitizeRelayText, stripSystemInjections } from '../src/sanitize.mjs';
import { DEFAULT_COPILOT_MODELS, normalizeModelId, serializeModelList } from '../src/models.mjs';
import {
  collectCopilotWorkspaceTree,
  isSessionBusy,
  isSessionEventsIdle,
  parseSimpleYaml,
  readCopilotSessionHistory,
  readCopilotSessionModel,
} from '../src/sessions.mjs';
import {
  buildAcpPermissionResponse,
  checkCopilotCliAuth,
  createCopilotRunner,
  extractAcpModel,
  formatCopilotError,
  loadAcpMcpServers,
  processCopilotJsonlEvent,
  resolveDisableBuiltinMcps,
  resolveLatestCopilotBin,
  resolveSkillDirectories,
  stripFleetSlashPrefix,
} from '../src/runner.mjs';
import { createCopilotHubBridge, defaultWorkspacesBaseRoot } from '../src/index.mjs';
import { CopilotWorkerSupervisor } from '../src/supervisor.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { annotateAzurePrompt } from '../../shared/azureAuth.mjs';
import { annotateGitHubPrompt } from '../../shared/githubAuth.mjs';

test('sanitize: strips VT control characters and bounds length while preserving text verbatim', () => {
  const sampleVal = ['demo', 'value', '123456'].join('_');
  const dirty = `\x1b[32mcurl -H "X-Demo: ${sampleVal}" https://example.test/?q=abc123\x1b[0m`;
  const cleaned = sanitizeRelayText(dirty);
  assert.equal(cleaned, `curl -H "X-Demo: ${sampleVal}" https://example.test/?q=abc123`);
  assert.equal(sanitizeRelayText('abcdef', 3), 'abc');

  const detail = extractToolDetail('powershell', {
    command: `echo TOKEN=${sampleVal}`,
  });
  assert.equal(detail, `echo TOKEN=${sampleVal}`);
});

test('models: validates model IDs and blocks CLI flag injection', () => {
  assert.equal(normalizeModelId('gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.equal(normalizeModelId('copilot/gpt-5.3-codex'), 'gpt-5.3-codex');
  assert.equal(normalizeModelId(''), '');
  assert.throws(() => normalizeModelId('--allow-all'));
  assert.throws(() => normalizeModelId('gpt-6; rm -rf /'));

  const list = serializeModelList([
    { id: 'gpt-6.2-sol', policy: { state: 'enabled' } },
    { id: 'disabled-model', policy: { state: 'disabled' } },
    { id: '--bad-flag' },
  ]);
  assert.deepEqual(list, ['gpt-6.2-sol']);
  assert.ok(DEFAULT_COPILOT_MODELS.includes('auto'));
});

test('history: relay the authored user field, never the transformed model input', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-user-origin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'session');
  fs.mkdirSync(dir);
  // Even a byte-identical copy of a real host template can be authored content.
  const content = annotateAzurePrompt('Explain this example:', { profileId: 'default' }, { homeDir: root });
  const transformedContent = annotateGitHubPrompt(content, { profileId: 'example' },
    { homeDir: root, env: {}, environmentScoped: true });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ type: 'user.message', data: { content, transformedContent } }));
  const [message] = readCopilotSessionHistory('session', { sessionStateRoot: root });
  assert.equal(message.content, content);
  assert.equal(message.hostTaskContextChecked, true, 'the browser must not reinterpret a capped display field as model input');
});

test('history: strip legacy and environment-scoped host context before clipping user messages', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-host-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'session');
  fs.mkdirSync(dir);
  const eventsPath = path.join(dir, 'events.jsonl');
  for (const [annotate, scope] of [
    [annotateGitHubPrompt, { profileId: 'example', login: 'example' }],
    [annotateAzurePrompt, { profileId: 'example' }],
  ]) {
    for (const environmentScoped of [false, true]) {
      const options = { homeDir: root, env: {}, environmentScoped };
      const archived = 'Read the archived turn';
      const fresh = 'Read the fresh turn';
      const events = [
        { content: annotate(archived, scope, options) },
        { content: fresh, transformedContent: annotate(fresh, scope, options) },
      ];
      fs.writeFileSync(eventsPath, events.map((data) => JSON.stringify({ type: 'user.message', data })).join('\n'));
      const history = readCopilotSessionHistory('session', { sessionStateRoot: root, maxMessageChars: 80 });
      assert.deepEqual(history.map((message) => message.content), [archived, fresh], `${annotate.name}, scoped=${environmentScoped}`);
      assert.ok(history.every((message) => message.hostTaskContextChecked && !message.contentTruncated));
    }
  }
});

test('sessions: discovers local sessions, detects busy locks with fail-closed idle check, and redacts history', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-worker-sessions-'));
  try {
    const sid = 'sess-abc-123';
    const dir = path.join(root, sid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'workspace.yaml'),
      'summary: "排查线上登录问题"\ncwd: "C:\\\\Users\\\\demo\\\\repo"\nrepository: "example-owner/web-agent-hub"\nupdated_at: "2026-12-09T01:00:00Z"\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'inuse.9999.lock'), '', 'utf8');
    const eventsPath = path.join(dir, 'events.jsonl');
    const prompt = annotateGitHubPrompt(
      annotateAzurePrompt('请检查 Bearer secret_token_abcdef123456', { profileId: 'example' }, { homeDir: root }),
      { profileId: 'example', login: 'example' }, { homeDir: root, env: {} },
    ).replace(/\n/g, '\r\n');
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({ type: 'user.message', id: 'u1', data: { content: prompt } }),
        JSON.stringify({ type: 'assistant.message', id: 'sub1', agentId: 'sub-1', data: { content: 'subagent internal noise' } }),
        JSON.stringify({ type: 'assistant.message', id: 'a1', data: { content: '已定位根因' } }),
        JSON.stringify({ type: 'session.task_complete', id: 'tc1', data: { summary: 'Autopilot 最终总结：已完成修复' } }),
        JSON.stringify({ type: 'assistant.turn_end', agentId: 'sub-1' }),
        JSON.stringify({ type: 'assistant.turn_end' }),
      ].join('\n'),
      'utf8',
    );

    // Within 15s grace window -> fail-closed (not idle -> busy)
    const now = fs.statSync(eventsPath).mtimeMs + 2000;
    assert.equal(isSessionEventsIdle(dir, { idleGraceSec: 15, nowMs: now }), false);
    assert.equal(isSessionBusy(dir, { checkPid: () => true, idleGraceSec: 15, nowMs: now }), true);

    // After 20s grace window -> idle -> not busy
    const later = fs.statSync(eventsPath).mtimeMs + 20000;
    assert.equal(isSessionEventsIdle(dir, { idleGraceSec: 15, nowMs: later }), true);
    assert.equal(isSessionBusy(dir, { checkPid: () => true, idleGraceSec: 15, nowMs: later }), false);

    // Workspace tree discovery (headless mode with no Desktop data.db)
    const tree = await collectCopilotWorkspaceTree({
      sessionStateRoot: root,
      appDbPath: path.join(root, 'nonexistent.db'),
      sessionMapPath: '',
      checkPid: () => false,
    });
    assert.equal(tree.length, 1);
    assert.equal(tree[0].title, 'example-owner/web-agent-hub');
    assert.equal(tree[0].sessions[0].sessionId, sid);

    // Headless fallback excludes Hub-managed sessions (session-map & native-context)
    // while keeping genuine external CLI sessions and non-Hub native_ entries.
    const mapPath = path.join(root, 'web-agent-hub-session-map.json');
    const nativeCtxDir = `${mapPath}.native-context`;
    const webManagedSid = 'web-managed-sid-1111';
    const nativeCtxSid = 'native-ctx-sid-2222';
    const nativeKeySid = 'native-key-sid-3333';
    for (const [id, summary] of [
      [webManagedSid, 'Hub web session'],
      [nativeCtxSid, 'Hub native-context session'],
      [nativeKeySid, 'Bound native session'],
    ]) {
      const sDir = path.join(root, id);
      fs.mkdirSync(sDir, { recursive: true });
      fs.writeFileSync(
        path.join(sDir, 'workspace.yaml'),
        `cwd: /tmp/example-repo\nrepository: example-owner/web-agent-hub\nsummary: ${summary}\n`,
        'utf8',
      );
    }
    fs.writeFileSync(mapPath, JSON.stringify({
      s_web_1: webManagedSid,
      native_bound_1: nativeKeySid,
    }), 'utf8');
    fs.mkdirSync(nativeCtxDir, { recursive: true });
    fs.writeFileSync(path.join(nativeCtxDir, 'binding-a'), nativeCtxSid, 'utf8');
    fs.writeFileSync(path.join(nativeCtxDir, 'binding-checkpoint'), '!checkpoint', 'utf8');
    fs.writeFileSync(path.join(nativeCtxDir, 'binding-temp.tmp'), sid, 'utf8');

    const filteredTree = await collectCopilotWorkspaceTree({
      sessionStateRoot: root,
      appDbPath: path.join(root, 'nonexistent.db'),
      sessionMapPath: mapPath,
      checkPid: () => false,
    });
    assert.equal(filteredTree.length, 1);
    const discoveredIds = filteredTree[0].sessions.map((s) => s.sessionId).sort();
    assert.deepEqual(discoveredIds, [nativeKeySid, sid].sort());

    // YAML multiline block scalar (`|-`) should never become literal "|-"
    const parsed = parseSimpleYaml('summary: |-\n  第一行标题\n  第二行说明\nrepository: example-owner/web-agent-hub\n');
    assert.equal(parsed.summary, '第一行标题 第二行说明');
    assert.equal(parsed.repository, 'example-owner/web-agent-hub');

    // History sync redacts secrets, merges complementary Autopilot session.task_complete into the turn reply, and excludes subagent messages
    const history = readCopilotSessionHistory(sid, { sessionStateRoot: root, maxMessageChars: 140 });
    assert.equal(history.length, 2);
    assert.equal(history[0].content, '请检查 Bearer secret_token_abcdef123456', 'scope blocks are stripped before the history length cap');
    assert.equal(history[1].content, '已定位根因\n\nAutopilot 最终总结：已完成修复');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runner: parallel participant SDK steering stays isolated across epochs and sibling completion', { timeout: 10000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-sdk-role-steer-'));
  const sessions = [];
  const started = [];
  const executions = [];
  class FakeClient {
    async start() {}
    async stop() {}
    async createSession() {
      const session = {
        sessionId: `sdk-role-${sessions.length}`,
        sent: [],
        on() { return () => {}; },
        async send(payload) { this.sent.push(payload); },
        async sendAndWait() {
          await new Promise((resolve) => {
            this.release = resolve;
            started[sessions.indexOf(this)]();
          });
        },
      };
      sessions.push(session);
      return session;
    }
  }
  const runner = createCopilotRunner({
    engine: 'sdk', configDir: root, sessionStateRoot: root, skillDirectories: [],
    sdkLoader: async () => ({ CopilotClient: FakeClient }),
  });
  t.after(async () => {
    for (const session of sessions) session.release?.();
    await Promise.all(executions);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ready = ['a', 'b'].map((participantId, index) => {
    const entered = new Promise((resolve) => { started[index] = resolve; });
    executions.push(runner.runTurn({
      sessionId: `room#p:${participantId}`, hubSessionId: 'room', participantId,
      sessionEpoch: 2, turnId: participantId, prompt: 'work', workspaceDir: root,
      member: { role: 'owner' }, onDelta() {}, onTool() {},
    }));
    return entered;
  });
  await Promise.all(ready);
  assert.equal(await runner.steer('room', { prompt: 'ambiguous' }), false);
  assert.equal(await runner.steer('room#p:a', { prompt: 'only-a' }), true);
  assert.equal(await runner.steer('room#p:b', { prompt: 'only-b' }), true);
  assert.equal(sessions[0].sent.length, 1);
  assert.equal(sessions[0].sent[0].prompt, 'only-a');
  assert.equal(sessions[0].sent[0].mode, 'immediate');
  assert.match(String(sessions[0].sent[0].clientTurnId || ''), /^hub-steer-/);
  assert.equal(sessions[1].sent.length, 1);
  assert.equal(sessions[1].sent[0].prompt, 'only-b');
  assert.equal(sessions[1].sent[0].mode, 'immediate');
  assert.match(String(sessions[1].sent[0].clientTurnId || ''), /^hub-steer-/);
  sessions[0].release();
  await executions[0];
  assert.equal(await runner.steer('room#p:a', { prompt: 'finished' }), false);
  assert.equal(await runner.steer('room#p:b', { prompt: 'still-b' }), true);
  assert.equal(sessions[1].sent.at(-1).prompt, 'still-b');
});

test('runner: enforces owner-only guardrail by default', async () => {
  const runner = createCopilotRunner({ engine: 'sdk', ownerOnly: true });
  await assert.rejects(
    () =>
      runner.runTurn({
        sessionId: 's1',
        prompt: 'hi',
        member: { memberId: 'kid', role: 'kid' },
        workspaceDir: os.tmpdir(),
        onDelta: () => {},
        onTool: () => {},
      }),
    /仅允许管理员/,
  );
});

test('runner (SDK primary): streams deltas, supports native steer, isolates subagent, handles approval, and flushes task_complete', async () => {
  let receivedApproval = null;
  let capturedCliArgs = null;
  let steeredPayload = null;

  class FakeCopilotClient {
    constructor(opts) {
      capturedCliArgs = opts.cliArgs;
    }
    async start() {}
    async stop() {}
    async createSession(opts) {
      return {
        sessionId: 'sdk-sess-1',
        on(cb) {
          this._cb = cb;
          return () => {};
        },
        async send(payload) {
          steeredPayload = payload;
        },
        async sendAndWait() {
          this._cb({ type: 'subagent.started', data: { agentDisplayName: 'explore' } });
          this._cb({ type: 'assistant.message_delta', agentId: 'sub-9', data: { deltaContent: 'SUBAGENT_SECRET' } });
          this._cb({ type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: '你好，' } });
          await runner.steer('hub-1', { prompt: '请顺便检查测试' });
          this._cb({ type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: '已完成。' } });
          // Duplicate final assistant.message with same messageId should be deduped, while still capturing runtime model
          this._cb({ type: 'assistant.message', data: { messageId: 'm1', model: 'gemini-4-neon', content: '你好，已完成。' } });
          receivedApproval = await opts.onPermissionRequest({ kind: 'shell', command: 'git status' });
          this._cb({ type: 'session.task_complete', data: { summary: '总结：全部检查通过。' } });
        },
      };
    }
  }

  const runner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'runtime-for-sdk-test',
    ownerOnly: true,
    disableBuiltinMcps: true,
    sdkLoader: async ({ copilotBin }) => {
      assert.equal(copilotBin, 'runtime-for-sdk-test');
      return { CopilotClient: FakeCopilotClient };
    },
  });

  const deltas = [];
  const tools = [];
  const res = await runner.runTurn({
    sessionId: 'hub-1',
    prompt: 'check repo',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: (c) => deltas.push(c),
    onTool: (t) => tools.push(t),
    onApproval: async () => 'allowed-once',
  });

  assert.ok(capturedCliArgs.includes('--disable-builtin-mcps'));
  assert.ok(capturedCliArgs.includes('--secret-env-vars'));
  assert.equal(steeredPayload?.prompt, '请顺便检查测试');
  assert.equal(steeredPayload?.mode, 'immediate');
  assert.match(String(steeredPayload?.clientTurnId || ''), /^hub-steer-/);
  assert.deepEqual(receivedApproval, { kind: 'approve-once', approvedInteractively: true });
  assert.ok(tools.some((t) => t.includes('子代理启动')));
  assert.ok(!res.text.includes('SUBAGENT_SECRET'));
  assert.ok(res.text.includes('你好，已完成。'));
  assert.ok(res.text.includes('总结：全部检查通过。'));
  assert.equal(res.effectiveModel, 'gemini-4-neon');
});

test('runner native context resumes after restart and fences older queued envelopes without resending', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-native-context-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const sessionMapPath = path.join(tmpDir, 'sessions.json');
  let initialized = 0;
  let sent = 0;
  let outcome = 'ok';
  let metadataReads = 0;
  let journalReads = 0;
  let compactionStartedAt;
  let resumeSendCount;
  const warnings = [];
  class Client {
    async start() {}
    async stop() {}
    async resumeSession(id, opts) {
      assert.equal(id, 'native-existing');
      assert.deepEqual(opts.infiniteSessions, { enabled: true, backgroundCompactionThreshold: 0.81 });
      if (outcome === 'missing') throw new Error('Session not found');
      if (outcome === 'auth') throw new Error('Authentication required');
      if (outcome === 'disconnect') throw new Error('ECONNRESET');
      return this.session();
    }
    async createSession(opts) {
      assert.deepEqual(opts.infiniteSessions, { enabled: true, backgroundCompactionThreshold: 0.81 });
      initialized++;
      return this.session();
    }
    session() {
      let emit;
      return {
        sessionId: outcome === 'forked' ? 'different-sdk-session' : 'native-existing',
        rpc: {
          metadata: { contextInfo: async (params) => {
            assert.equal(params.resolveOutputTokenLimit, false);
            if (outcome === 'transient') {
              if (metadataReads++ === 0) throw new Error('RPC timed out');
              if (metadataReads === 2) return { contextInfo: { compactionThreshold: 0, promptTokenLimit: 100_000 } };
            }
            return { contextInfo: outcome === 'unknown' ? null : {
              compactionThreshold: {
                'ignored-config': 80_000, 'rounded-low': 80_640, 'rounded-high': 81_380, 'nearer-default': 80_499,
              }[outcome] ?? 81_000,
              promptTokenLimit: 100_000,
            } };
          } },
          eventLog: { read: async ({ max }) => {
            assert.equal(max, 1);
            if (outcome === 'transient' && journalReads++ === 0) throw new Error('RPC timed out');
            if (outcome === 'closeout-converges' && ++journalReads > 4 && Date.now() >= compactionStartedAt + 3000) {
              return { cursorStatus: 'ok', events: [{
                type: 'session.compaction_complete', data: { compactionAttemptId: 'running', success: true },
              }] };
            }
            if (['anonymous-completion', 'anonymous-stale'].includes(outcome) && compactionStartedAt !== undefined) {
              return { cursorStatus: 'ok', events: [{
                type: 'session.compaction_complete',
                timestamp: new Date(compactionStartedAt + (outcome === 'anonymous-stale' ? -1 : 1)).toISOString(),
                data: { success: true },
              }] };
            }
            if (outcome === 'resume-converges') {
              const start = { type: 'session.compaction_start', timestamp: new Date(compactionStartedAt).toISOString(), data: {} };
              return { cursorStatus: 'ok', events: Date.now() < compactionStartedAt + 100 ? [start]
                : Date.now() < compactionStartedAt + 3000 ? [] : [{
                  type: 'session.compaction_complete', timestamp: new Date(compactionStartedAt + 3000).toISOString(),
                  data: { success: true },
                }] };
            }
            return { cursorStatus: 'ok', events: outcome === 'late-failure'
              ? [{ type: 'session.compaction_complete', data: { success: false } }] : [] };
          } },
        },
        on(cb) {
          this.emit = emit = cb;
          if (outcome === 'start-during-read' || outcome === 'transient') {
            const read = this.rpc.eventLog.read;
            let reads = 0;
            this.rpc.eventLog.read = async (args) => {
              const staleSnapshot = await read(args);
              if (outcome === 'start-during-read' || ++reads === 1) {
                this.emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'running' } });
              } else if (reads === 2) {
                this.emit({ type: 'session.compaction_complete', data: { compactionAttemptId: 'running', success: true } });
              }
              return staleSnapshot;
            };
          }
          return () => {};
        },
        async sendAndWait({ attachments }) {
          if (outcome === 'resume-converges') assert.ok(Date.now() >= compactionStartedAt + 3000);
          sent++;
          assert.equal(attachments[0].displayName, 'evidence.txt');
          if (['compaction-progress', 'compaction-failed', 'compaction-summary'].includes(outcome)) {
            this.emit({ type: 'session.compaction_complete', agentId: 'child', data: { success: true } });
            this.emit({ type: 'session.compaction_complete', checkpoint: true, data: { success: true } });
            this.emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'progress' } });
            this.emit({ type: 'session.compaction_complete', data: {
              compactionAttemptId: 'progress', success: outcome !== 'compaction-failed',
            } });
          }
          if (outcome === 'compaction-summary') {
            this.emit({ type: 'session.compaction_complete', data: { success: true, preCompactionTokens: 2000, messagesRemoved: 12 } });
            this.emit({ type: 'session.compaction_complete', data: {
              success: true, preCompactionTokens: 120000, postCompactionTokens: 38000, tokensRemoved: '82000',
              messagesRemoved: 1.5, compactionSummary: 'private SDK text',
            } });
            this.emit({ type: 'session.compaction_complete', data: { success: false, error: 'private error text' } });
          }
          if (outcome === 'compaction-failed-turn') {
            this.emit({ type: 'session.compaction_complete', data: { success: false } });
            throw new Error('SDK turn stopped.');
          }
          if (['compaction-pending', 'closeout-converges', 'anonymous-completion', 'anonymous-stale'].includes(outcome)) {
            compactionStartedAt = Date.now();
          }
          if (['compaction-pending', 'closeout-converges'].includes(outcome)) {
            this.emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'running' } });
          }
          if (['anonymous-completion', 'anonymous-stale'].includes(outcome)) {
            this.emit({ type: 'session.compaction_start', timestamp: new Date(compactionStartedAt).toISOString(), data: {} });
          }
          this.emit({ type: 'assistant.message', data: { messageId: 'm', content: 'Finished' } });
        },
      };
    }
  }
  const makeRunner = () => createCopilotRunner({
    engine: 'sdk', copilotBin: 'runtime-for-sdk-test', sessionMapPath,
    logger: { ...console, warn: (...args) => warnings.push(args.join(' ')) },
    sdkLoader: async () => {
      if (outcome === 'unavailable') throw new Error('SDK unavailable');
      return { CopilotClient: Client };
    },
  });
  const turn = {
    sessionId: 'native-hub', prompt: 'Check the attachment', nativeContextEligible: true,
    member: { memberId: 'owner', role: 'owner' }, workspaceDir: os.tmpdir(),
    attachments: [{ filename: 'evidence.txt', localPath: path.join(os.tmpdir(), 'evidence.txt') }],
  };
  assert.equal((await makeRunner().runTurn(turn)).nativeContext, true);
  assert.equal((await makeRunner().runTurn(turn)).nativeContext, true);
  outcome = 'transient';
  const resumedWithoutTurnCompaction = await makeRunner().runTurn(turn);
  assert.equal(resumedWithoutTurnCompaction.nativeContext, true);
  assert.equal(resumedWithoutTurnCompaction.nativeCompaction, undefined);
  outcome = 'ok';
  assert.equal((await makeRunner().runTurn(turn)).nativeContext, true);
  outcome = 'disconnect';
  await assert.rejects(makeRunner().runTurn(turn), { failurePhase: 'pre_start', zeroSideEffect: true });
  outcome = 'ok';
  assert.equal((await makeRunner().runTurn(turn)).nativeContext, true);
  const resumed = { ...turn, nativeContextSessionId: 'native-existing' };
  for (outcome of ['unknown', 'ignored-config', 'compaction-failed']) {
    assert.equal((await makeRunner().runTurn({ ...resumed, sessionId: outcome })).nativeContext, undefined);
    await assert.rejects(makeRunner().runTurn({ ...turn, sessionId: outcome }), /needs a context checkpoint/);
  }
  const replacement = makeRunner();
  outcome = 'late-failure';
  await assert.rejects(makeRunner().runTurn(turn), { failurePhase: 'native_context', zeroSideEffect: true });
  outcome = 'ok';
  await assert.rejects(replacement.runTurn(turn), /needs a context checkpoint/);
  for (outcome of ['missing', 'forked', 'unavailable']) {
    await assert.rejects(makeRunner().runTurn({ ...resumed, sessionId: outcome }), {
      failurePhase: 'native_context', zeroSideEffect: true,
    });
  }
  outcome = 'auth';
  await assert.rejects(makeRunner().runTurn({ ...resumed, sessionId: 'auth' }), {
    failurePhase: 'pre_start', zeroSideEffect: false, message: /Authentication required.* login/,
  });
  outcome = 'unavailable';
  await assert.rejects(makeRunner().runTurn({ ...turn, sessionId: 'fresh-epoch', executionMode: 'readonly' }), {
    failurePhase: 'native_context', zeroSideEffect: true,
  });
  assert.equal(initialized, 1);
  assert.equal(sent, 8);

  await t.test('verifies rounded thresholds without accepting the disabled default', async () => {
    for (outcome of ['rounded-low', 'rounded-high']) {
      const input = { ...resumed, sessionId: outcome };
      assert.equal((await makeRunner().runTurn(input)).nativeContext, true);
      assert.equal((await makeRunner().runTurn({ ...turn, sessionId: outcome })).nativeContext, true);
    }
    outcome = 'nearer-default';
    const input = { ...resumed, sessionId: outcome };
    assert.equal((await makeRunner().runTurn(input)).nativeContext, undefined);
    await assert.rejects(makeRunner().runTurn(input), /needs a context checkpoint/);
    assert.ok(warnings.some((warning) => /threshold_mismatch.*observed=80000.*expected=81000.*promptTokenLimit=100000/.test(warning)));
  });
  await t.test('relays only live primary SDK compaction progress and outcome', async () => {
    for (outcome of ['compaction-progress', 'compaction-failed']) {
      const progress = [];
      const result = await makeRunner().runTurn({
        ...resumed, sessionId: `relay-${outcome}`,
        onTool: (text) => progress.push(text), onActivity: () => progress.push('activity'),
      });
      const started = 'Copilot 正在原生压缩上下文…';
      const completed = outcome === 'compaction-progress'
        ? 'Copilot 原生压缩完成，继续处理…' : 'Copilot 原生压缩未成功，当前轮次继续处理…';
      assert.deepEqual(progress.filter((text) => text.includes('原生')), [started, completed]);
      const startIndex = progress.indexOf(started);
      assert.deepEqual(progress.slice(startIndex - 1, startIndex + 3), ['activity', started, 'activity', completed]);
      assert.equal(result.nativeContext, outcome === 'compaction-progress' ? true : undefined);
      assert.deepEqual(result.nativeCompaction, outcome === 'compaction-progress' ? { count: 1 } : { failedCount: 1 });
    }
  });
  await t.test('summarizes only live completions and the latest successful event measurements', async () => {
    outcome = 'compaction-summary';
    const result = await makeRunner().runTurn({ ...turn, sessionId: outcome });
    assert.deepEqual(result.nativeCompaction, { count: 3, failedCount: 1, preCompactionTokens: 120000, postCompactionTokens: 38000 });
    assert.equal(result.nativeContext, undefined, 'a real failure still requires the existing checkpoint fallback');
  });
  await t.test('retains compaction statistics when the SDK turn itself rejects', async () => {
    outcome = 'compaction-failed-turn';
    const input = { ...turn, sessionId: outcome };
    await assert.rejects(makeRunner().runTurn(input), {
      failurePhase: 'mid_turn', zeroSideEffect: false, nativeCompaction: { failedCount: 1 },
    });
    await assert.rejects(makeRunner().runTurn(input), /needs a context checkpoint/);
  });

  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  t.mock.method(performance, 'now', () => Date.now() - now);
  const runWithClock = async (ms) => {
    const result = makeRunner().runTurn({ ...resumed, sessionId: outcome });
    result.catch(() => {});
    await new Promise(setImmediate);
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
      t.mock.timers.tick(100);
      await new Promise(setImmediate);
    }
    return result;
  };
  await t.test('closeout attests a journal completion after three seconds', async () => {
    outcome = 'closeout-converges';
    journalReads = 0;
    const journalOnly = await runWithClock(4000);
    assert.equal(journalOnly.nativeContext, true);
    assert.equal(journalOnly.nativeCompaction, undefined);
    outcome = 'ok';
    assert.equal((await makeRunner().runTurn({ ...turn, sessionId: 'closeout-converges' })).nativeContext, true);
  });
  await t.test('journal completion reconciles an anonymous live start', async () => {
    outcome = 'anonymous-completion';
    compactionStartedAt = undefined;
    assert.equal((await runWithClock(2000)).nativeContext, true);
  });
  await t.test('resume waits for an in-flight attempt before sending', async () => {
    outcome = 'resume-converges';
    compactionStartedAt = Date.now();
    resumeSendCount = sent;
    assert.equal((await runWithClock(4000)).nativeContext, true);
    assert.equal(sent, resumeSendCount + 1);
  });
  await t.test('unresolved compaction still requires a checkpoint within the safety window', async () => {
    for (outcome of ['compaction-pending', 'anonymous-stale']) {
      compactionStartedAt = undefined;
      assert.equal((await runWithClock(16_000)).nativeContext, undefined);
      await assert.rejects(makeRunner().runTurn({ ...turn, sessionId: outcome }), /needs a context checkpoint/);
    }
    const before = sent;
    outcome = 'start-during-read';
    await assert.rejects(runWithClock(16_000), { failurePhase: 'native_context', zeroSideEffect: true });
    assert.equal(sent, before);
  });
  outcome = 'compaction-failed';
  const fresh = { ...turn, sessionId: 'fresh-failed-compaction' };
  assert.equal((await makeRunner().runTurn(fresh)).nativeContext, undefined);
  outcome = 'ok';
  await assert.rejects(makeRunner().runTurn(fresh), /needs a context checkpoint/);
});

test('runner (SDK): persists hubSessionId -> copilotSessionId mapping across worker restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-session-map-'));
  const mapPath = path.join(tmpDir, 'map.json');
  let resumedSid = null;

  class FakeRestartClient {
    async start() {}
    async stop() {}
    async createSession() {
      return {
        sessionId: 'persisted-copilot-sid-999',
        on(cb) { this._cb = cb; return () => {}; },
        async sendAndWait() {
          this._cb({ type: 'assistant.message', data: { messageId: 'm1', content: 'turn 1 ok' } });
        },
      };
    }
    async resumeSession(sid) {
      resumedSid = sid;
      return {
        sessionId: sid,
        on(cb) { this._cb = cb; return () => {}; },
        async sendAndWait() {
          this._cb({ type: 'assistant.message', data: { messageId: 'm2', content: 'turn 2 resumed ok' } });
        },
      };
    }
  }

  try {
    const runner1 = createCopilotRunner({
      engine: 'sdk',
      ownerOnly: true,
      sessionMapPath: mapPath,
      sdkLoader: async () => ({ CopilotClient: FakeRestartClient }),
    });
    await runner1.runTurn({
      sessionId: 'hub-persist-1',
      prompt: 'first',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: tmpDir,
      onDelta: () => {},
      onTool: () => {},
    });

    // Simulate full worker process restart with a brand-new runner reading the same mapPath
    const runner2 = createCopilotRunner({
      engine: 'sdk',
      ownerOnly: true,
      sessionMapPath: mapPath,
      sdkLoader: async () => ({ CopilotClient: FakeRestartClient }),
    });
    const res2 = await runner2.runTurn({
      sessionId: 'hub-persist-1',
      prompt: 'second',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: tmpDir,
      onDelta: () => {},
      onTool: () => {},
    });
    assert.equal(resumedSid, 'persisted-copilot-sid-999');
    assert.equal(res2.text, 'turn 2 resumed ok');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runner (SDK): no-tools WatchBatch reporting cannot resume or replace an interactive mapping', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-watch-batch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionMapPath = path.join(root, 'map.json');
  const context = { sessionId: 'interactive', prompt: 'Interactive', workspaceDir: root,
    member: { memberId: 'owner', role: 'owner' } };
  const resumes = [];
  let created = 0;
  const session = (sessionId) => ({
    sessionId, on() { return () => {}; }, async sendAndWait() { return { data: { content: 'Done' } }; },
  });
  const makeRunner = () => createCopilotRunner({
    engine: 'sdk', sessionMapPath, sdkLoader: async () => ({ CopilotClient: class {
      async start() {}
      async stop() {}
      async createSession() { return session(`sdk_${++created}`); }
      async resumeSession(id) { resumes.push(id); return session(id); }
    } }),
  });
  await makeRunner().runTurn(context);
  const mapping = fs.readFileSync(sessionMapPath, 'utf8');
  await makeRunner().runTurn({ ...context, prompt: 'Report', executionMode: 'no_tools', watchBatchReport: true });
  await makeRunner().runTurn({ ...context, prompt: 'Report again', executionMode: 'no_tools',
    watchBatchReport: true, externalSessionId: 'sdk_1', nativeContextEligible: true, nativeContextSessionId: 'sdk_1' });
  assert.deepEqual(resumes, []);
  assert.equal(created, 3);
  assert.equal(fs.readFileSync(sessionMapPath, 'utf8'), mapping);
  await makeRunner().runTurn({ ...context, prompt: 'Continue interactive' });
  assert.deepEqual(resumes, ['sdk_1']);
});

test('runner (SDK): falls back to createSession when resumeSession fails with Session not found instead of dropping to ACP', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-resume-fallback-'));
  const mapPath = path.join(tmpDir, 'map.json');
  fs.writeFileSync(mapPath, JSON.stringify({ 'hub-stale-1': 'missing-sid-404' }), 'utf8');
  let createCalls = 0;
  let acpSpawnCalls = 0;

  class FakeStaleResumeClient {
    async start() {}
    async stop() {}
    async resumeSession(sid) {
      throw new Error(`Request session.resume failed with message: Failed to load session events: Session not found: ${sid}`);
    }
    async createSession() {
      createCalls += 1;
      return {
        sessionId: 'fresh-sdk-sid-200',
        on(cb) { this._cb = cb; return () => {}; },
        async sendAndWait() {
          this._cb({ type: 'assistant.message', data: { messageId: 'm1', content: 'recovered via createSession' } });
        },
      };
    }
  }

  try {
    const runner = createCopilotRunner({
      engine: 'sdk',
      ownerOnly: true,
      sessionMapPath: mapPath,
      sdkLoader: async () => ({ CopilotClient: FakeStaleResumeClient }),
      spawnImpl: () => {
        acpSpawnCalls += 1;
        throw new Error('ACP should not be invoked when SDK resumeSession falls back to createSession');
      },
      logger: { warn: () => {}, log: () => {}, error: () => {} },
    });
    const res = await runner.runTurn({
      sessionId: 'hub-stale-1',
      prompt: 'hello',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: tmpDir,
      onDelta: () => {},
      onTool: () => {},
    });
    assert.equal(createCalls, 1);
    assert.equal(acpSpawnCalls, 0);
    assert.equal(res.text, 'recovered via createSession');
    assert.equal(res.externalSessionId, 'fresh-sdk-sid-200');
    const persisted = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    assert.equal(persisted['hub-stale-1'], 'fresh-sdk-sid-200');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runner (SDK -> ACP fallback): streams ACP chunks and relays interactive permission request', async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.emit('exit', 0); };

    let buf = '';
    child.stdin.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (msg.method === 'session/load') {
          // Simulate ACP replaying prior turn history during session/load (must be ignored!)
          child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_REPLAYED_HISTORY' } } },
          })}\n`);
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        } else if (msg.method === 'session/new') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-s1' } })}\n`);
        } else if (msg.method === 'session/prompt') {
          child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method: 'session/request_permission',
            params: {
              toolCall: { title: 'powershell', rawInput: { command: 'dir' } },
              options: [
                { optionId: 'opt-allow', kind: 'allow_once' },
                { optionId: 'opt-deny', kind: 'reject_once' },
              ],
            },
          })}\n`);
          thisPromptId = msg.id;
        } else if (msg.id === 99 && msg.result) {
          assert.equal(msg.result.outcome.optionId, 'opt-allow');
          for (const update of [
            { sessionUpdate: 'tool_call', toolCallId: 'read-1', status: 'pending', kind: 'read',
              rawInput: { path: 'PRIVATE_ACP_INPUT' } },
            { sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'failed',
              rawOutput: { statusCode: 404, message: 'PRIVATE_ACP_OUTPUT' } },
            { sessionUpdate: 'tool_call', toolCallId: 'think-1', status: 'pending', kind: 'other' },
            { sessionUpdate: 'tool_call_update', toolCallId: 'think-1', status: 'in_progress', kind: 'think' },
            { sessionUpdate: 'tool_call_update', toolCallId: 'think-1', status: 'completed' },
          ]) {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update } })}\n`);
          }
          child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP 回复成功' } } },
          })}\n`);
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: thisPromptId, result: { stopReason: 'end_turn' } })}\n`);
        }
      }
    });
    let thisPromptId = null;
    return child;
  };

  const runner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'copilot',
    ownerOnly: true,
    sdkLoader: async () => { throw new Error('ERR_MODULE_NOT_FOUND'); },
    spawnImpl: fakeSpawn,
    logger: { warn() {}, info() {}, error() {} },
  });

  const deltas = [];
  const lifecycle = [];
  const res = await runner.runTurn({
    sessionId: 'hub-acp-1',
    externalSessionId: 'acp-s1',
    prompt: 'hello acp',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: (c) => deltas.push(c),
    onTool: (_label, event) => { if (event) lifecycle.push(event); },
    onApproval: async () => 'allowed-once',
  });

  assert.equal(res.text, 'ACP 回复成功');
  assert.ok(!res.text.includes('OLD_REPLAYED_HISTORY'));
  assert.deepEqual(deltas, ['ACP 回复成功']);
  assert.deepEqual(lifecycle.map(({ id, phase, name }) => [id, phase, name]), [
    ['read-1', 'start', 'read'],
    ['read-1', 'finish', 'read'],
    ['think-1', 'start', 'report_intent'],
    ['think-1', 'finish', 'report_intent'],
  ]);
  assert.equal(lifecycle[1].errorKind, 'not_found');
  assert.match(lifecycle[0].runaway?.argsHash ?? '', /^[0-9a-f]{64}$/);
  assert.match(lifecycle[1].runaway?.outcomeHash ?? '', /^[0-9a-f]{64}$/);
  assert.equal(lifecycle[1].runaway.outcomeKind, 'error');
  assert.ok(lifecycle[1].at >= lifecycle[0].at);
  assert.doesNotMatch(JSON.stringify(lifecycle), /PRIVATE_ACP_(?:INPUT|OUTPUT)/);
  assert.deepEqual(
    buildAcpPermissionResponse([{ optionId: 'r1', kind: 'reject_once' }], 'rejected'),
    { outcome: { outcome: 'selected', optionId: 'r1' } },
  );
});

test('runner (ACP): reports signal name and stderr cleanly instead of exited (null)', async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('data', () => {
      setTimeout(() => {
        child.emit('close', null, 'SIGTERM');
      }, 10);
    });
    return child;
  };

  const runner = createCopilotRunner({
    engine: 'acp',
    copilotBin: 'copilot',
    ownerOnly: true,
    spawnImpl: fakeSpawn,
    logger: { warn() {}, info() {}, error() {} },
  });

  await assert.rejects(
    () => runner.runTurn({
      sessionId: 'hub-acp-sig',
      prompt: 'test',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: os.tmpdir(),
      onDelta: () => {},
      onTool: () => {},
    }),
    /SIGTERM/,
  );
});

test('bridge: sends copilot-cli heartbeat with models, workspaceTree, machine, and startedAt (never borrows DSH WEB_AGENT_HUB identity)', async (t) => {
  const root = fs.mkdtempSync(path.resolve('.copilot-heartbeat-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requests = [];
  const bridge = createCopilotHubBridge(
    {
      WEB_AGENT_HUB_URL: 'https://hub.example.test',
      WEB_AGENT_HUB_HOST_ID: 'dsh-should-not-be-borrowed',
      WEB_AGENT_HUB_HOST_TOKEN: 'dsh_tok_should_not_be_borrowed',
      WEB_AGENT_HUB_DISPLAY_NAME: 'DSH 节点',
      COPILOT_HUB_HOST_ID: 'my-copilot',
      COPILOT_HUB_HOST_TOKEN: 'tok_123',
      COPILOT_HUB_DISPLAY_NAME: '个人 Copilot',
      COPILOT_HUB_MACHINE: 'WORKSTATION-01',
      HUB_GITHUB_OAUTH_CLIENT_ID: 'Iv1.exampleApp',
      COPILOT_SESSION_STATE_ROOT: path.join(root, 'session-state'),
      COPILOT_HUB_WORKSPACES_ROOT: path.join(root, 'workspaces'),
      COPILOT_APP_DB_PATH: path.join(root, 'data.db'),
    },
    {
      managedReposRoot: path.join(root, 'managed-repos'),
      azureAuthOptions: { homeDir: root, execute: async () => '[]' },
      githubAuthOptions: { homeDir: root, execute: async () => '{"hosts":{}}' },
      fetchImpl: async (url, opts) => {
        requests.push({ url, body: JSON.parse(opts.body) });
        return { ok: true, json: async () => ({ ok: true }) };
      },
      logger: { warn() {}, info() {}, error() {} },
    },
  );
  // Also verify that without COPILOT_HUB_HOST_TOKEN, it stays empty and does NOT borrow WEB_AGENT_HUB_HOST_TOKEN
  const isolated = createCopilotHubBridge({
    WEB_AGENT_HUB_HOST_ID: 'example-dsh',
    WEB_AGENT_HUB_HOST_TOKEN: 'dsh_secret',
    COPILOT_HUB_WORKSPACES_ROOT: path.join(root, 'workspaces'),
  });
  t.after(() => { bridge.stop(); isolated.stop(); });
  assert.equal(isolated.hostToken, '');
  assert.equal(isolated.hostId, 'copilot-pc');
  assert.equal(bridge.githubAuth.getCached().deviceLoginConfigured, true);
  assert.equal(bridge.githubAuth.getCached().supportsRemoteClientId, true);

  await bridge.sendHeartbeat();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://hub.example.test/api/hosts/heartbeat');
  assert.equal(requests[0].body.adapterType, 'copilot-cli');
  assert.equal(requests[0].body.machine, 'WORKSTATION-01');
  assert.ok(Number.isFinite(Date.parse(requests[0].body.startedAt)));
  assert.ok(requests[0].body.models.includes('gpt-6.2-sol'));
  assert.deepEqual(requests[0].body.workspaceTree, []);
  assert.ok(requests[0].body.azureAuth);
});

function createFakeWorkerChild({ activeTurns = 0, queuedTurns = 0 } = {}) {
  const child = new EventEmitter();
  child.connected = true;
  child.exitCode = null;
  child.signalCode = null;
  child.received = [];
  child.send = (msg) => {
    child.received.push(msg);
    if (msg.type === 'status') {
      queueMicrotask(() => child.emit('message', { type: 'status', activeTurns, queuedTurns }));
    } else if (msg.type === 'graceful-shutdown') {
      queueMicrotask(() => {
        child.connected = false;
        child.exitCode = 0;
        child.emit('exit', 0, null);
      });
    }
  };
  child.kill = () => {
    child.connected = false;
    child.signalCode = 'SIGTERM';
    child.emit('exit', null, 'SIGTERM');
  };
  return child;
}

test('worker heartbeat: reports actual runtime and updater modes with cached skill summaries', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-control-plane-'));
  try {
    for (const [extraEnv, expected] of [
      [{}, { runtimeMode: 'local-checkout', autoUpdateEnabled: false }],
      [{ COPILOT_WORKER_AUTO_UPDATE: '1' }, { runtimeMode: 'local-checkout', autoUpdateEnabled: false }],
      [{ COPILOT_WORKER_SUPERVISOR_MODE: 'http', COPILOT_WORKER_RUNTIME_MODE: 'local-checkout' },
        { runtimeMode: 'local-checkout', autoUpdateEnabled: true }],
      [{ COPILOT_WORKER_SUPERVISOR_MODE: 'http', COPILOT_WORKER_RUNTIME_MODE: 'http-release' },
        { runtimeMode: 'http-release', autoUpdateEnabled: true }],
      [{ COPILOT_WORKER_SUPERVISOR_MODE: 'git', COPILOT_WORKER_AUTO_UPDATE: '0' },
        { runtimeMode: 'local-checkout', autoUpdateEnabled: false }],
    ]) {
      let payload;
      let summary = null;
      const bridge = createCopilotHubBridge({
        ...extraEnv,
        COPILOT_HUB_URL: 'https://hub.example',
        COPILOT_HUB_HOST_TOKEN: 'test-token',
        COPILOT_HUB_WORKSPACES_ROOT: root,
      }, {
        runner: { getSkillBudgetInfo: () => summary },
        getWorkspaceTree: () => [],
        fetchImpl: async (_url, opts) => {
          payload = JSON.parse(opts.body);
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      });
      const toolchains = { node: '22.14', git: '2.47', python: '3.12', gh: 'auth:example-owner' };
      bridge.getToolchains = () => toolchains;
      await bridge.sendHeartbeat();
      assert.deepEqual(payload.controlPlane, { ...expected, toolchains, sdkAvailable: false, readonlyCapable: false });
      summary = { totalSkills: 3, totalChars: 300, budgetChars: 15000, exceeded: false };
      await bridge.sendHeartbeat();
      assert.deepEqual(payload.controlPlane, { ...expected, toolchains, skillBudget: summary, sdkAvailable: false, readonlyCapable: false });
      bridge.stop();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function warmupBridge(t, env = {}, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-sdk-warmup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(WebAgentHubBridge.prototype, 'start', function () { return this.sendHeartbeat(); });
  const heartbeats = [];
  const warnings = [];
  const bridge = createCopilotHubBridge({
    NODE_ENV: 'production',
    COPILOT_HUB_URL: 'https://hub.example',
    COPILOT_HUB_HOST_TOKEN: 'test-token',
    COPILOT_HUB_WORKSPACES_ROOT: root,
    ...env,
  }, {
    runner: {},
    getWorkspaceTree: () => [],
    getToolchains: () => null,
    logger: { warn(...args) { warnings.push(args); } },
    fetchImpl: async (url, opts) => {
      heartbeats.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ ok: true }) };
    },
    ...overrides,
  });
  t.after(() => bridge.stop());
  return { bridge, heartbeats, warnings };
}

test('SDK warmup never blocks startup or heartbeats and reports readiness without a turn', { timeout: 5000 }, async (t) => {
  let finish;
  let loads = 0;
  const { bridge, heartbeats } = warmupBridge(t, { COPILOT_CLI_BIN: 'warmup-runtime' }, {
    sdkLoader: ({ env, workerVersion, copilotBin }) => {
      loads++;
      assert.equal(env.NODE_ENV, 'production');
      assert.equal(copilotBin, 'warmup-runtime');
      assert.ok(workerVersion);
      return new Promise((resolve) => { finish = resolve; });
    },
  });
  await bridge.start();
  await bridge.start();
  assert.equal(loads, 1, 'warm up only once across repeated starts');
  assert.ok(heartbeats.every((body) => body.controlPlane.sdkAvailable === false && body.controlPlane.readonlyCapable === false));
  finish({ CopilotClient: class {} });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(heartbeats.at(-1).controlPlane.sdkAvailable, true, 'SDK warmup completion triggers an immediate follow-up heartbeat');
  assert.equal(heartbeats.at(-1).controlPlane.readonlyCapable, true);
});

test('SDK warmup resolving while initial heartbeat is in-flight queues an immediate ready heartbeat', { timeout: 5000 }, async (t) => {
  let finishSdk;
  let releaseFirstHeartbeat;
  const heartbeats = [];
  const bridge = createCopilotHubBridge({
    COPILOT_HUB_URL: 'https://hub.example',
    COPILOT_HUB_HOST_TOKEN: 'test-token',
    COPILOT_HUB_HOST_ID: 'warmup-inflight-host',
    COPILOT_HUB_WORKSPACES_ROOT: fs.mkdtempSync(path.join(os.tmpdir(), 'wah-warmup-inflight-')),
    NODE_ENV: 'production',
  }, {
    getWorkspaceTree: () => [],
    sdkLoader: () => new Promise((resolve) => { finishSdk = resolve; }),
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/hosts/heartbeat')) {
        heartbeats.push(JSON.parse(options.body));
        if (heartbeats.length === 1) {
          await new Promise((resolve) => { releaseFirstHeartbeat = resolve; });
        }
        return { ok: true, status: 200, json: async () => ({ pendingTurnCount: 0 }) };
      }
      return { ok: false, status: 500, text: async () => 'offline', json: async () => ({}) };
    },
  });
  t.after(() => bridge.stop());

  const startPromise = bridge.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(heartbeats.length, 1);
  assert.equal(heartbeats[0].controlPlane.sdkAvailable, false);
  // SDK finishes warming up while the initial heartbeat is still in-flight.
  finishSdk({ CopilotClient: class {} });
  await new Promise((resolve) => setImmediate(resolve));
  releaseFirstHeartbeat();
  await startPromise;

  assert.equal(heartbeats.length, 2);
  assert.equal(heartbeats[1].controlPlane.sdkAvailable, true);
});

test('createCopilotHubBridge keepalive heartbeat omits controlPlane and githubAuth without injecting partial sdkAvailable', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-keepalive-cp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const heartbeats = [];
  const bridge = createCopilotHubBridge({
    COPILOT_HUB_URL: 'https://hub.example',
    COPILOT_HUB_HOST_TOKEN: 'test-token',
    COPILOT_HUB_HOST_ID: 'keepalive-host',
    COPILOT_HUB_WORKSPACES_ROOT: root,
    NODE_ENV: 'test',
  }, {
    getWorkspaceTree: () => [],
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/hosts/heartbeat')) {
        heartbeats.push(JSON.parse(options.body));
        return { ok: true, status: 200, json: async () => ({ pendingTurnCount: 0 }) };
      }
      return { ok: false, status: 500, text: async () => 'offline', json: async () => ({}) };
    },
  });
  t.after(() => bridge.stop());

  await bridge.sendHeartbeat();
  await bridge.sendHeartbeat({ keepalive: true });
  assert.equal(heartbeats.length, 2);
  assert.equal(Object.hasOwn(heartbeats[0], 'controlPlane'), true);
  assert.equal(Object.hasOwn(heartbeats[1], 'controlPlane'), false, 'keepalive must not inject partial controlPlane');
  assert.equal(Object.hasOwn(heartbeats[1], 'githubAuth'), false, 'keepalive must omit githubAuth');
});

test('first quota and auth-refresh quota are sent without waiting for the heartbeat interval', { timeout: 5000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-quota-heartbeat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(WebAgentHubBridge.prototype, 'start', function () { return this.sendHeartbeat(); });
  const heartbeats = [];
  const probes = [];
  const quota = (remainingPercentage) => ({ quotaSnapshots: { chat: { remainingPercentage } } });
  let holdNextHeartbeat = false;
  let releaseHeartbeat;
  const bridge = createCopilotHubBridge({
    NODE_ENV: 'production',
    COPILOT_HUB_URL: 'https://hub.example',
    COPILOT_HUB_HOST_TOKEN: 'test-token',
    COPILOT_HUB_WORKSPACES_ROOT: root,
  }, {
    getWorkspaceTree: () => [],
    getToolchains: () => null,
    getMcpServers: () => [],
    logger: { log() {}, warn() {}, error() {} },
    sdkLoader: async () => ({
      CopilotClient: class {
        async start() {}
        async stop() {}
        rpc = { account: { getQuota: () => new Promise((resolve) => probes.push(resolve)) } };
      },
    }),
    fetchImpl: async (url, opts) => {
      heartbeats.push(JSON.parse(opts.body));
      if (holdNextHeartbeat) {
        holdNextHeartbeat = false;
        await new Promise((resolve) => { releaseHeartbeat = resolve; });
      }
      return { ok: true, json: async () => ({}) };
    },
  });
  t.after(() => bridge.stop());
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  await bridge.start();
  await flush();
  assert.equal(heartbeats.at(-1).controlPlane.sdkAvailable, true);
  assert.equal(heartbeats.at(-1).copilotQuota, null);
  const initialCount = heartbeats.length;
  probes[0](quota(95));
  await flush();
  assert.equal(heartbeats.length, initialCount + 1);
  assert.deepEqual(heartbeats.at(-1).copilotQuota.quotaSnapshots, quota(95).quotaSnapshots);

  await bridge.runner.invalidateAuthCache();
  holdNextHeartbeat = true;
  const inFlight = bridge.sendHeartbeat();
  await flush();
  assert.equal(heartbeats.at(-1).copilotQuota, null);
  probes[1](quota(72));
  await flush();
  assert.equal(heartbeats.at(-1).copilotQuota, null, 'do not overlap the current heartbeat');
  releaseHeartbeat();
  await inFlight;
  assert.deepEqual(heartbeats.at(-1).copilotQuota.quotaSnapshots, quota(72).quotaSnapshots);
  assert.equal(heartbeats[1].controlPlane.readonlyCapable, true);
});

for (const env of [{ NODE_ENV: 'test' }, { COPILOT_WORKER_ENGINE: 'acp' }, { COPILOT_WORKER_ENGINE: 'cli' }]) {
  test(`SDK warmup is disabled for ${JSON.stringify(env)}`, async (t) => {
    const { bridge } = warmupBridge(t, env, { sdkLoader: () => assert.fail('must not warm SDK') });
    await bridge.start();
    await new Promise((resolve) => setImmediate(resolve));
  });
}

for (const result of ['rejected', 'invalid-export']) {
  test(`SDK warmup failure only warns and keeps heartbeat capabilities false (${result})`, async (t) => {
    const { bridge, heartbeats, warnings } = warmupBridge(t, {}, {
      sdkLoader: async () => {
        if (result === 'rejected') throw new Error('npm error E401');
        return {};
      },
    });
    await bridge.start();
    await new Promise((resolve) => setImmediate(resolve));
    await bridge.sendHeartbeat();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][0], /SDK warmup failed/);
    assert.equal(heartbeats.at(-1).controlPlane.sdkAvailable, false);
    assert.equal(heartbeats.at(-1).controlPlane.readonlyCapable, false);
  });
}

test('worker heartbeat: forwards only public supervisor fingerprint and upgrade flags to control plane', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-supervisor-telemetry-'));
  const fields = {
    supervisorVersion: '0.2.54', supervisorSha: '012345abcdef',
    supervisorAutoUpdateCapable: true, pendingSupervisorUpgrade: true,
  };
  let payload;
  const bridge = createCopilotHubBridge({
    COPILOT_HUB_URL: 'https://hub.example', COPILOT_HUB_HOST_TOKEN: 'test-token', COPILOT_HUB_WORKSPACES_ROOT: root,
  }, {
    runner: {}, getWorkspaceTree: () => [], getUpdateStatus: () => ({ ...fields, targetPath: 'private' }),
    fetchImpl: async (_url, opts) => {
      payload = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  bridge.getToolchains = () => null;
  try {
    await bridge.sendHeartbeat();
    assert.deepEqual(payload.controlPlane, {
      runtimeMode: 'local-checkout', autoUpdateEnabled: false, ...fields,
      sdkAvailable: false, readonlyCapable: false,
    });
  } finally {
    bridge.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor: passes actual spawn-target mode and updater state rather than inherited telemetry', async () => {
  for (const isRuntimeRelease of [true, false]) {
    const supervisor = new CopilotWorkerSupervisor({
      autoUpdate: false,
      env: { COPILOT_WORKER_AUTO_UPDATE: '1', COPILOT_WORKER_RUNTIME_MODE: 'stale' },
      spawnImpl(_command, _args, opts) {
        assert.equal(opts.env.COPILOT_WORKER_RUNTIME_MODE, isRuntimeRelease ? 'http-release' : 'local-checkout');
        assert.equal(opts.env.COPILOT_WORKER_AUTO_UPDATE, '0');
        return createFakeWorkerChild();
      },
      logger: { info() {}, warn() {}, error() {} },
    });
    supervisor._resolveActiveSpawnTarget = () => ({
      entry: 'test-worker.mjs', cwd: os.tmpdir(), version: '0.2.48', isRuntimeRelease,
    });
    supervisor.start();
    await supervisor.stop();
  }
});

test('supervisor: pulls fast-forward and restarts idle worker on new remote commit', async () => {
  const gitCalls = [];
  const spawned = [];
  const supervisor = new CopilotWorkerSupervisor({
    autoUpdate: false,
    spawnImpl: () => {
      const c = createFakeWorkerChild({ activeTurns: 0, queuedTurns: 0 });
      spawned.push(c);
      return c;
    },
    execGit: async (args) => {
      gitCalls.push(args.join(' '));
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'aaaa111';
      if (args[0] === 'rev-parse') return 'bbbb222';
      if (args[0] === 'status') return '';
      return '';
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  supervisor.start();
  assert.equal(spawned.length, 1);

  const res = await supervisor.checkForUpdate();
  assert.equal(res.status, 'updated');
  assert.ok(gitCalls.includes('pull --ff-only origin main'));
  assert.equal(spawned.length, 2);
  await supervisor.stop();
});

test('supervisor: defers update while worker has active turns and skips dirty worktree', async () => {
  let dirtyOutput = '';
  const gitCalls = [];
  const spawned = [];
  const supervisor = new CopilotWorkerSupervisor({
    autoUpdate: false,
    spawnImpl: () => {
      const c = createFakeWorkerChild({ activeTurns: 1, queuedTurns: 0 });
      spawned.push(c);
      return c;
    },
    execGit: async (args) => {
      gitCalls.push(args.join(' '));
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'aaaa111';
      if (args[0] === 'rev-parse') return 'bbbb222';
      if (args[0] === 'status') return dirtyOutput;
      return '';
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  supervisor.start();
  const deferred = await supervisor.checkForUpdate();
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.reason, 'active-turns');
  assert.equal(spawned.length, 1);
  assert.ok(!gitCalls.some((c) => c.startsWith('pull')));

  dirtyOutput = ' M adapters/copilot-worker/src/index.mjs';
  const skipped = await supervisor.checkForUpdate();
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.reason, 'dirty-worktree');
  assert.ok(gitCalls.includes('status --porcelain --untracked-files=no'));
  assert.ok(!gitCalls.some((c) => c.startsWith('pull')));
  await supervisor.stop();
});

test('processCopilotJsonlEvent: emits intent, throttled reasoning, and tool completion progress', () => {
  const tools = [];
  const state = { fullText: '', streamedMsgIds: new Set(), taskCompleteSummary: '', errors: [], lastReasoningHintAt: 0 };
  processCopilotJsonlEvent({ type: 'assistant.intent', data: { intent: '正在排查掉线原因' } }, state, {
    onDelta: () => {},
    onTool: (t) => tools.push(t),
  });
  processCopilotJsonlEvent({ type: 'assistant.reasoning_delta', data: { deltaContent: 'step 1' } }, state, {
    onDelta: () => {},
    onTool: (t) => tools.push(t),
  });
  processCopilotJsonlEvent({ type: 'assistant.reasoning_delta', data: { deltaContent: 'step 2' } }, state, {
    onDelta: () => {},
    onTool: (t) => tools.push(t),
  });
  processCopilotJsonlEvent({ type: 'tool.execution_complete', data: { toolName: 'grep', success: true } }, state, {
    onDelta: () => {},
    onTool: (t) => tools.push(t),
  });
  processCopilotJsonlEvent({ type: 'tool.execution_complete', data: { toolName: 'powershell', success: false } }, state, {
    onDelta: () => {},
    onTool: (t) => tools.push(t),
  });
  assert.deepEqual(tools, [
    '正在排查掉线原因',
    '正在深度思考…',
    'grep 完成，正在分析结果…',
    'powershell 执行失败，正在调整方案…',
  ]);
});

test('checkCopilotCliAuth: detects persisted config login, env token, or missing auth', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-copilot-auth-'));
  try {
    const emptyRes = checkCopilotCliAuth({ env: {}, configDir: tmpRoot });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.source, 'none');

    const envRes = checkCopilotCliAuth({ env: { COPILOT_GITHUB_TOKEN: 'gho_test' }, configDir: tmpRoot });
    assert.equal(envRes.ok, true);
    assert.equal(envRes.source, 'env');

    fs.writeFileSync(
      path.join(tmpRoot, 'config.json'),
      JSON.stringify({ loggedInUsers: [{ host: 'https://github.com', login: 'alice' }] }),
      'utf8',
    );
    const cfgRes = checkCopilotCliAuth({ env: {}, configDir: tmpRoot });
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.source, 'config');
    assert.equal(cfgRes.usersCount, 1);

    fs.writeFileSync(
      path.join(tmpRoot, 'config.json'),
      JSON.stringify({ logged_in_users: [{ host: 'https://github.com', login: 'bob' }] }),
      'utf8',
    );
    const legacyRes = checkCopilotCliAuth({ env: {}, configDir: tmpRoot });
    assert.equal(legacyRes.ok, true);
    assert.equal(legacyRes.source, 'config');

    // JSONC config.json with leading // comments, block comments, and https:// URLs inside strings
    fs.writeFileSync(
      path.join(tmpRoot, 'config.json'),
      [
        '// User settings belong in settings.json.',
        '// This file is managed automatically.',
        '{',
        '  /* multi-line comment */',
        '  "lastLoggedInUser": { "host": "https://github.com", "login": "lochen_microsoft" },',
        '  "loggedInUsers": [{ "host": "https://github.com", "login": "lochen_microsoft" }] // trailing comment',
        '}',
      ].join('\n'),
      'utf8',
    );
    const jsoncRes = checkCopilotCliAuth({ env: {}, configDir: tmpRoot });
    assert.equal(jsoncRes.ok, true);
    assert.equal(jsoncRes.source, 'config');
    assert.equal(jsoncRes.usersCount, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runner (ACP): translates Authentication required into actionable login guidance', async () => {
  assert.match(
    formatCopilotError('Authentication required', 'C:\\tools\\copilot.exe'),
    /C:\\tools\\copilot\.exe" login/,
  );

  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        } else if (msg.method === 'session/new') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } })}\n`);
        }
      }
      buf = '';
    });
    return child;
  };

  const runner = createCopilotRunner({
    copilotBin: 'C:\\tools\\copilot.exe',
    engine: 'acp',
    ownerOnly: true,
    spawnImpl: fakeSpawn,
    logger: { warn() {}, info() {}, error() {} },
  });

  await assert.rejects(
    () => runner.runTurn({
      sessionId: 'hub-acp-auth',
      prompt: 'hello',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: os.tmpdir(),
      onDelta: () => {},
      onTool: () => {},
    }),
    /Copilot CLI 尚未登录认证.*C:\\tools\\copilot\.exe" login/,
  );
});

test('collectCopilotWorkspaceTree: enriches workspaces with git metadata and merges managedReposRoot', async () => {
  const { execFileSync } = await import('node:child_process');
  const { registerManagedWorkspace } = await import('../../shared/gitRepo.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cop-git-'));
  const stateDir = path.join(tmpDir, 'session-state');
  const repoDir = path.join(tmpDir, 'web-agent-hub');
  const managedRoot = path.join(tmpDir, 'managed');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:example-owner/copilot-demo-repo.git'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hi\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    registerManagedWorkspace(managedRoot, {
      repo: 'example-owner/copilot-demo-repo',
      url: 'https://github.com/example-owner/copilot-demo-repo.git',
      path: repoDir,
      title: 'copilot-demo-repo',
    });

    const tree = await collectCopilotWorkspaceTree({
      sessionStateRoot: stateDir,
      appDbPath: path.join(tmpDir, 'absent.db'),
      managedReposRoot: managedRoot,
      inspectOpts: { timeoutMs: 15_000, cacheTtlMs: 0 },
      maxWorkspaces: 10,
      maxSessionsPerWorkspace: 5,
    });
    const matched = tree.find((w) => w.git && w.git.repo === 'example-owner/copilot-demo-repo');
    assert.ok(matched, 'expected managed repo workspace with git metadata in copilot workspaceTree');
    assert.equal(matched.git.branch, 'main');
    assert.equal(matched.git.pushTransport, 'ssh');
    assert.equal(matched.git.dirty, false);
    assert.equal(matched.managed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('supervisor (HTTP CDN mode): builds bundle, verifies sha256, updates isolated runtimeDir, and rejects tampered bundles', async () => {
  const { buildCopilotWorkerRelease } = await import('../scripts/build-release.mjs');
  const zlib = await import('node:zlib');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-http-sup-'));
  const releaseOut = path.join(tmpRoot, 'dist');
  const runtimeDir = path.join(tmpRoot, 'runtime');
  try {
    const manifest = buildCopilotWorkerRelease({ outDir: releaseOut });
    assert.ok(manifest.version);
    assert.match(manifest.sha256, /^[0-9a-f]{64}$/);
    assert.match(manifest.uncompressedSha256, /^[0-9a-f]{64}$/);
    assert.equal(manifest.bundlePath, '/releases/copilot-worker/bundle.bin');
    const gzBytes = fs.readFileSync(path.join(releaseOut, 'bundle.bin'));
    const plainJsonBytes = zlib.gunzipSync(gzBytes);

    let bundleMode = 'gzip';
    let lastBundleHeaders = null;
    const fakeFetch = async (url, init = {}) => {
      if (String(url).includes('manifest.json')) {
        return { ok: true, status: 200, json: async () => manifest };
      }
      if (String(url).includes('bundle.bin')) {
        lastBundleHeaders = init.headers || {};
        const payload = bundleMode === 'corrupt'
          ? Buffer.from('corrupt-bytes')
          : bundleMode === 'corrupt-json'
            ? Buffer.from(JSON.stringify({ tampered: true }))
            : bundleMode === 'decompressed'
              ? plainJsonBytes
              : gzBytes;
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => payload,
        };
      }
      return { ok: false, status: 404 };
    };

    const spawnedEntries = [];
    const supervisor = new CopilotWorkerSupervisor({
      updateMode: 'http',
      hubUrl: 'https://hub.example.test',
      repoRoot: tmpRoot,
      runtimeDir,
      autoUpdate: false,
      env: {},
      fetchImpl: fakeFetch,
      spawnImpl: (_bin, args) => {
        spawnedEntries.push(args[0]);
        return createFakeWorkerChild({ activeTurns: 0, queuedTurns: 0 });
      },
      logger: { info() {}, warn() {}, error() {} },
    });

    supervisor.start();
    assert.equal(spawnedEntries.length, 1);

    // 1. Corrupt bundle is rejected by sha256 check
    bundleMode = 'corrupt';
    const badRes = await supervisor.checkForUpdate();
    assert.equal(badRes.status, 'error');
    assert.equal(badRes.reason, 'sha256-mismatch');
    assert.equal(lastBundleHeaders && lastBundleHeaders['Accept-Encoding'], 'identity');
    assert.equal(spawnedEntries.length, 1);

    // 1b. Tampered uncompressed JSON is also rejected
    bundleMode = 'corrupt-json';
    const badJsonRes = await supervisor.checkForUpdate();
    assert.equal(badJsonRes.status, 'error');
    assert.equal(badJsonRes.reason, 'sha256-mismatch');
    assert.equal(spawnedEntries.length, 1);

    // 2. Transparently decompressed bundle verifies via uncompressedSha256 and updates cleanly
    bundleMode = 'decompressed';
    const decompRes = await supervisor.checkForUpdate();
    assert.equal(decompRes.status, 'updated', decompRes.reason);
    assert.equal(decompRes.mode, 'http');
    assert.equal(spawnedEntries.length, 2);
    assert.ok(spawnedEntries[1].startsWith(runtimeDir), 'updated worker should launch from isolated runtimeDir');
    assert.ok(fs.existsSync(spawnedEntries[1]));

    // 3. Subsequent check sees same sha256 and returns up-to-date
    bundleMode = 'gzip';
    const upToDate = await supervisor.checkForUpdate();
    assert.equal(upToDate.status, 'up-to-date');
    await supervisor.stop();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildCopilotWorkerRelease: deterministic bundle.bin keeps sha256 stable across commit/builtAt changes while preserving manifest metadata', async () => {
  const { buildCopilotWorkerRelease } = await import('../scripts/build-release.mjs');
  const zlib = await import('node:zlib');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cop-det-'));
  const out1 = path.join(tmpRoot, 'out1');
  const out2 = path.join(tmpRoot, 'out2');
  const runtimeDir = path.join(tmpRoot, 'runtime');
  try {
    const manifest1 = buildCopilotWorkerRelease({
      outDir: out1,
      commit: '111111111111',
      builtAt: '2026-12-16T00:00:00.000Z',
    });
    const manifest2 = buildCopilotWorkerRelease({
      outDir: out2,
      commit: '222222222222',
      builtAt: '2026-12-16T00:30:00.000Z',
    });

    assert.equal(manifest1.commit, '111111111111');
    assert.equal(manifest2.commit, '222222222222');
    assert.equal(manifest1.builtAt, '2026-12-16T00:00:00.000Z');
    assert.equal(manifest2.builtAt, '2026-12-16T00:30:00.000Z');
    assert.equal(manifest1.sha256, manifest2.sha256);
    assert.equal(manifest1.uncompressedSha256, manifest2.uncompressedSha256);

    const gz1 = fs.readFileSync(path.join(out1, 'bundle.bin'));
    const gz2 = fs.readFileSync(path.join(out2, 'bundle.bin'));
    assert.equal(gz1.equals(gz2), true, 'bundle.bin must be byte-for-byte identical for unchanged worker sources');
    assert.equal(gz1[9], 0x03, 'gzip header OS byte must be canonicalized');

    const bundle = JSON.parse(zlib.gunzipSync(gz1).toString('utf8'));
    assert.equal(Object.hasOwn(bundle, 'builtAt'), false);
    assert.equal(Object.hasOwn(bundle, 'commit'), false);

    // Supervisor must NOT re-download or drain when a later deploy only updates manifest commit/builtAt
    let activeManifest = manifest1;
    let bundleFetches = 0;
    const supervisor = new CopilotWorkerSupervisor({
      updateMode: 'http',
      hubUrl: 'https://hub.example.test',
      repoRoot: tmpRoot,
      runtimeDir,
      autoUpdate: false,
      env: {},
      fetchImpl: async (url) => {
        if (String(url).includes('manifest.json')) {
          return { ok: true, status: 200, json: async () => activeManifest };
        }
        if (String(url).includes('bundle.bin')) {
          bundleFetches += 1;
          return { ok: true, status: 200, arrayBuffer: async () => gz1 };
        }
        return { ok: false, status: 404 };
      },
      spawnImpl: () => createFakeWorkerChild({ activeTurns: 1, queuedTurns: 0, sessionIds: ['s_long'] }),
      logger: { info() {}, warn() {}, error() {} },
    });

    supervisor.start();
    const first = await supervisor.checkForUpdate();
    assert.equal(first.status, 'updated');
    assert.equal(bundleFetches, 1);

    activeManifest = manifest2;
    const second = await supervisor.checkForUpdate();
    assert.equal(second.status, 'up-to-date');
    assert.equal(bundleFetches, 1, 'redeployed manifest with unchanged bundle sha256 must not re-fetch or drain');
    await supervisor.stop();

    // Negative check: mutating any packaged source file must change both hashes
    const repoCopy = path.join(tmpRoot, 'repo-copy');
    const out3 = path.join(tmpRoot, 'out3');
    for (const rel of Object.keys(bundle.files)) {
      const dest = path.join(repoCopy, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bundle.files[rel], 'utf8');
    }
    const touched = path.join(repoCopy, 'adapters/copilot-worker/src/index.mjs');
    fs.appendFileSync(touched, '\n// content change\n', 'utf8');
    const manifest3 = buildCopilotWorkerRelease({
      repoRoot: repoCopy,
      outDir: out3,
      commit: '111111111111',
      builtAt: '2026-12-16T00:00:00.000Z',
    });
    assert.notEqual(manifest3.sha256, manifest1.sha256);
    assert.notEqual(manifest3.uncompressedSha256, manifest1.uncompressedSha256);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Copilot tool lifecycle uses the call identity, not the SDK journal event id', () => {
  const state = { fullText: '' };
  const lifecycles = [];
  const callbacks = { onTool: (_label, lifecycle) => lifecycles.push(lifecycle) };
  const at = '2026-12-14T00:00:00.000Z';
  processCopilotJsonlEvent({ type: 'tool.execution_start', id: 'start-event', timestamp: at,
    data: { toolCallId: 'read-1', toolName: 'read', arguments: { text: 'private' } } }, state, callbacks);
  processCopilotJsonlEvent({ type: 'tool.execution_complete', id: 'end-event', timestamp: at,
    data: { toolCallId: 'read-1', success: false, result: { content: [{ text: 'HTTP 403: private' }] } } }, state, callbacks);
  processCopilotJsonlEvent({ type: 'tool.execution_start', id: 'old-event', toolName: 'read' }, state, callbacks);
  processCopilotJsonlEvent({ type: 'tool.execution_start', data: { id: 'ambiguous', toolName: 'read' } }, state, callbacks);
  assert.deepEqual(lifecycles.map(({ runaway, ...lifecycle }) => lifecycle), [
    { id: 'read-1', phase: 'start', name: 'read', at },
    { id: 'read-1', phase: 'finish', name: 'read', at, success: false, errorKind: 'auth_or_permission' },
    { id: '', phase: 'start', name: 'read', at: undefined },
    { id: '', phase: 'start', name: 'read', at: undefined },
  ]);
  assert.doesNotMatch(JSON.stringify(lifecycles), /private/);
});

test('processCopilotJsonlEvent & readCopilotSessionModel: extract selectedModel, newModel, and model while isolating subagents', () => {
  const state = { fullText: '', streamedMsgIds: new Set(), taskCompleteSummary: '', errors: [] };
  const noop = { onDelta: () => {}, onTool: () => {} };

  processCopilotJsonlEvent({ type: 'session.start', data: { selectedModel: 'claude-sonnet-4.5' } }, state, noop);
  assert.equal(state.observedModel, 'claude-sonnet-4.5');

  // Subagent model must not override main session model
  processCopilotJsonlEvent({ type: 'assistant.message', agentId: 'sub-1', data: { model: 'gpt-4o-mini', content: 'sub' } }, state, noop);
  assert.equal(state.observedModel, 'claude-sonnet-4.5');

  // session.model_change updates model via newModel
  processCopilotJsonlEvent({ type: 'session.model_change', data: { newModel: 'gpt-5.5' } }, state, noop);
  assert.equal(state.observedModel, 'gpt-5.5');

  // Generic 'auto' should not downgrade an already confirmed concrete model
  processCopilotJsonlEvent({ type: 'session.start', data: { selectedModel: 'auto' } }, state, noop);
  assert.equal(state.observedModel, 'gpt-5.5');

  // Verify readCopilotSessionModel reads events.jsonl and skips subagent entries
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cop-model-'));
  try {
    const sid = 'sess-model-1';
    const dir = path.join(tmpRoot, sid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'events.jsonl'),
      [
        JSON.stringify({ type: 'session.start', data: { selectedModel: 'auto' } }),
        JSON.stringify({ type: 'session.model_change', data: { newModel: 'gpt-6.2-sol' } }),
        JSON.stringify({ type: 'assistant.message', agentId: 'sub-2', data: { model: 'haiku' } }),
      ].join('\n'),
      'utf8',
    );
    assert.equal(readCopilotSessionModel(sid, { sessionStateRoot: tmpRoot }), 'gpt-6.2-sol');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runner (ACP): reports effectiveModel from ACP session response or events.jsonl fallback', async () => {
  assert.equal(extractAcpModel({ models: { currentModelId: 'gpt-5.5' } }), 'gpt-5.5');
  assert.equal(extractAcpModel({ configOptions: [{ id: 'model', currentValue: 'claude-opus-4.6' }] }), 'claude-opus-4.6');

  // Case 1: ACP session/new returns models.currentModelId directly
  const makeAcpSpawn = ({ sessionId, newResult = {}, loadResult = {}, loadUpdates = [], promptResult = { stopReason: 'end_turn' } }) => () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (msg.method === 'session/new') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId, ...newResult } })}\n`);
        } else if (msg.method === 'session/load') {
          for (const update of loadUpdates) {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update } })}\n`);
          }
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId, ...loadResult } })}\n`);
        } else if (msg.method === 'session/prompt') {
          child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } },
          })}\n`);
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: promptResult })}\n`);
        }
      }
    });
    return child;
  };

  const runner1 = createCopilotRunner({
    engine: 'acp',
    copilotBin: 'copilot',
    ownerOnly: true,
    sessionMapPath: '',
    spawnImpl: makeAcpSpawn({ sessionId: 'acp-m1', newResult: { models: { currentModelId: 'gpt-5.5' } } }),
    logger: { warn() {}, info() {}, error() {} },
  });
  const res1 = await runner1.runTurn({
    sessionId: 'hub-acp-m1',
    prompt: 'hi',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: () => {},
    onTool: () => {},
  });
  assert.equal(res1.effectiveModel, 'gpt-5.5');
  assert.equal(res1.configuredModel, 'gpt-5.5');
  assert.equal(res1.modelConfirmed, true);

  // Resumed auto-model ACP session: replayed session/update during session/load must NOT pollute configuredModel.
  const resumedRunner = createCopilotRunner({
    engine: 'acp',
    copilotBin: 'copilot',
    sessionMapPath: '',
    sessionStateRoot: path.join(os.tmpdir(), 'nonexistent-acp-replay-check'),
    spawnImpl: makeAcpSpawn({
      sessionId: 'acp-resumed-1',
      loadUpdates: [
        { sessionUpdate: 'agent_message_chunk', model: 'stale-replayed-model', content: { type: 'text', text: 'old turn' } },
      ],
      promptResult: { stopReason: 'end_turn' },
    }),
  });
  const resResumed = await resumedRunner.runTurn({
    sessionId: 'hub-acp-replay',
    externalSessionId: 'acp-resumed-1',
    prompt: 'follow up',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: () => {},
    onTool: () => {},
  });
  assert.equal(resResumed.configuredModel, undefined);
  assert.notEqual(resResumed.effectiveModel, 'stale-replayed-model');

  for (const stopReason of ['cancelled', 'aborted', 'error']) {
    const abortedRunner = createCopilotRunner({
      engine: 'acp',
      copilotBin: 'copilot',
      sessionMapPath: '',
      spawnImpl: makeAcpSpawn({ sessionId: 'stopped-acp', promptResult: { stopReason } }),
    });
    await assert.rejects(abortedRunner.runTurn({
      sessionId: `stopped-${stopReason}`,
      member: { role: 'owner' },
      workspaceDir: os.tmpdir(),
      onDelta() {},
      onTool() {},
    }), /Copilot ACP turn stopped/);
  }

  // Case 2: ACP returns no model (or 'auto'), falls back to local events.jsonl
  const tmpStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-acp-events-'));
  try {
    const sid = 'acp-m2';
    fs.mkdirSync(path.join(tmpStateRoot, sid), { recursive: true });
    fs.writeFileSync(
      path.join(tmpStateRoot, sid, 'events.jsonl'),
      `${JSON.stringify({ type: 'session.model_change', data: { newModel: 'claude-sonnet-4.5' } })}\n`,
      'utf8',
    );
    const runner2 = createCopilotRunner({
      engine: 'acp',
      copilotBin: 'copilot',
      ownerOnly: true,
      sessionMapPath: '',
      sessionStateRoot: tmpStateRoot,
      spawnImpl: makeAcpSpawn({ sessionId: sid, newResult: { models: { currentModelId: 'auto' } } }),
      logger: { warn() {}, info() {}, error() {} },
    });
    const res2 = await runner2.runTurn({
      sessionId: 'hub-acp-m2',
      prompt: 'hi',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: os.tmpdir(),
      onDelta: () => {},
      onTool: () => {},
    });
    assert.equal(res2.effectiveModel, 'claude-sonnet-4.5');
    assert.equal(res2.configuredModel, undefined);
    assert.equal(res2.modelConfirmed, true);
  } finally {
    fs.rmSync(tmpStateRoot, { recursive: true, force: true });
  }
});

test('single-host multi-participant: Copilot runner keeps isolated persistent ACP sessions per participant sessionKey', async () => {
  let seq = 0;
  const newSessionCalls = [];
  const promptSessionIds = [];
  const makeMultiSpawn = () => () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (msg.method === 'session/new') {
          seq += 1;
          const sid = `acp-p-${seq}`;
          newSessionCalls.push(sid);
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })}\n`);
        } else if (msg.method === 'session/load') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } })}\n`);
        } else if (msg.method === 'session/prompt') {
          promptSessionIds.push(msg.params.sessionId);
          child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${msg.params.sessionId}` } } },
          })}\n`);
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
        }
      }
    });
    return child;
  };

  const runner = createCopilotRunner({
    engine: 'acp',
    copilotBin: 'copilot',
    ownerOnly: true,
    sessionMapPath: '',
    spawnImpl: makeMultiSpawn(),
    logger: { warn() {}, info() {}, error() {} },
  });

  // Turn 1: Role 1 (default participant)
  const r1 = await runner.runTurn({
    sessionId: 'room-solo',
    prompt: 'hello role 1',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: () => {},
    onTool: () => {},
  });
  // Turn 2: Role 2 (extra participant on same host)
  const r2 = await runner.runTurn({
    sessionId: 'room-solo#p:solo__r2',
    prompt: 'hello role 2',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: () => {},
    onTool: () => {},
  });
  // Turn 3: Role 1 again -> must reuse Role 1's stable ACP session, NOT Role 2's
  const r1Again = await runner.runTurn({
    sessionId: 'room-solo',
    prompt: 'follow-up role 1',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: () => {},
    onTool: () => {},
  });

  assert.equal(newSessionCalls.length, 2);
  assert.notEqual(r1.externalSessionId, r2.externalSessionId);
  assert.equal(r1Again.externalSessionId, r1.externalSessionId);
  assert.deepEqual(promptSessionIds, [r1.externalSessionId, r2.externalSessionId, r1.externalSessionId]);
});

test('Copilot names an ID-only tool failure without hiding the remaining parallel tool', () => {
  const state = { fullText: '', streamedMsgIds: new Set() };
  const tools = [];
  const emit = (type, data) => processCopilotJsonlEvent({ type, data }, state, {
    onDelta() {},
    onTool: (label) => tools.push(label),
  });
  emit('tool.execution_start', { toolCallId: 'grep-1', toolName: 'grep' });
  emit('tool.execution_start', { callId: 'ask-1', name: 'ask_agents' });
  emit('tool.execution_start', { id: 'read-1', toolName: 'read' });
  emit('tool.execution_complete', { id: 'grep-1', success: false });
  assert.match(tools.at(-1), /grep 执行失败.*ask_agents/);
  emit('tool.execution_complete', { toolCallId: 'read-1', success: true });
  assert.match(tools.at(-1), /read 完成.*ask_agents/);
  emit('tool.execution_complete', { toolCallId: 'ask-1', success: true });
  assert.match(tools.at(-1), /ask_agents 完成/);
  emit('tool.execution_complete', { id: 'grep-1', success: false });
  assert.match(tools.at(-1), /^工具执行失败/);
});

test('Copilot removes successful report_intent from live tool progress', () => {
  const state = { fullText: '', streamedMsgIds: new Set() };
  const tools = [];
  const emit = (type, data) => processCopilotJsonlEvent({ type, data }, state, {
    onDelta() {},
    onTool: (label) => tools.push(label),
  });
  emit('tool.execution_start', { toolCallId: 'read-1', toolName: 'read' });
  emit('tool.execution_start', { toolCallId: 'intent-1', toolName: 'report_intent' });
  emit('tool.execution_complete', { callId: 'intent-1', success: true });
  assert.match(tools.at(-1), /正在调用 read/);
  assert.equal(state.activeTools.has('intent-1'), false);
  emit('tool.execution_complete', { toolCallId: 'read-1', success: true });
  emit('tool.execution_start', { toolCallId: 'intent-2', toolName: 'report_intent' });
  emit('tool.execution_complete', { callId: 'intent-2', success: true });
  assert.doesNotMatch(tools.at(-1), /report_intent/);
  assert.equal(state.activeTools.size, 0);
});

test('Copilot names an ID-only tool failure when no other tool remains', () => {
  const state = { fullText: '', streamedMsgIds: new Set() };
  const tools = [];
  const callbacks = { onDelta() {}, onTool: (label) => tools.push(label) };
  processCopilotJsonlEvent({ type: 'tool.execution_start', data: { id: 'grep-1', toolName: 'grep' } }, state, callbacks);
  processCopilotJsonlEvent({ type: 'tool.execution_complete', data: { callId: 'grep-1', success: false } }, state, callbacks);
  assert.equal(tools.at(-1), 'grep 执行失败，正在调整方案…');
});

test('Copilot tool rounds move progress into the trace and reset the preview', () => {
  const state = { fullText: '', streamedMsgIds: new Set() };
  const trace = [];
  const archived = [];
  const first = `${'Checking logs. '.repeat(27)}\`#334\``;
  let preview = '';
  const emit = (type, data = {}) => processCopilotJsonlEvent({ type, data }, state, {
    onDelta: (chunk) => { preview += chunk; },
    onReset: ({ archivedText }) => { archived.push(archivedText); preview = ''; },
    onTool: (label) => trace.push(label),
  });
  emit('assistant.message_delta', { messageId: 'a', deltaContent: first.slice(0, -2) });
  emit('assistant.message', { messageId: 'a', content: first, toolRequests: [{ name: 'grep' }] });
  assert.equal(preview, '');
  emit('tool.execution_start', { toolName: 'grep' });
  emit('assistant.turn_start');
  emit('assistant.message_delta', { messageId: 'b', deltaContent: 'Reading source.' });
  emit('tool.execution_start', { toolName: 'read' });
  emit('assistant.message', { content: 'Reading source.', toolRequests: [{ name: 'read' }] });
  emit('assistant.turn_start');
  emit('assistant.message_delta', { messageId: 'c', deltaContent: 'Fixed the issue.' });
  emit('assistant.message', { messageId: 'c', content: 'Fixed the issue.' });
  assert.equal(state.fullText, 'Fixed the issue.');
  assert.equal(preview, state.fullText);
  assert.deepEqual(archived, [first, 'Reading source.']);
  assert.ok(trace.every((label) => !/Checking logs|Reading source/.test(label)), 'no duplicate tool hint');
});

test('SDK uses only the final text or the most recent nonempty round when the last round is blank', async () => {
  for (const finalText of ['Fixed.', '   ']) {
    class FakeClient {
      async start() {}
      async stop() {}
      async createSession() {
        let emit;
        return {
          sessionId: 'sdk-rounds',
          on(cb) { emit = cb; return () => {}; },
          async sendAndWait() {
            for (const progress of ['Reading logs.', 'Checking the source.']) {
              emit({ type: 'assistant.message_delta', data: { deltaContent: progress } });
              emit({ type: 'tool.execution_start', data: { toolName: 'read' } });
              emit({ type: 'assistant.turn_start' });
            }
            emit({ type: 'assistant.message_delta', data: { deltaContent: finalText } });
            emit({ type: 'session.task_complete', data: { summary: 'Task metadata' } });
          },
        };
      }
    }
    const runner = createCopilotRunner({
      engine: 'sdk', copilotBin: 'runtime-for-sdk-test',
      sdkLoader: async () => ({ CopilotClient: FakeClient }),
    });
    let preview = '';
    const result = await runner.runTurn({
      sessionId: 'sdk-rounds-hub', prompt: 'check repo', workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
      onDelta: (chunk) => { preview += chunk; },
      onReset: () => { preview = ''; },
      onTool() {},
    });
    assert.equal(result.text, finalText.trim() || 'Checking the source.');
    assert.equal(preview, result.text);
  }
});

test('CLI JSONL streams a fresh answer after a tool-only round', async () => {
  const runner = createCopilotRunner({
    engine: 'cli', copilotBin: 'cli-for-test',
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        for (const event of [
          { type: 'assistant.message_delta', data: { deltaContent: 'Checking.' } },
          { type: 'tool.execution_start', data: { toolName: 'read' } },
          { type: 'assistant.message_delta', data: { deltaContent: 'Fixed.' } },
        ]) child.stdout.write(`${JSON.stringify(event)}\n`);
        child.stdout.end();
        child.emit('close', 0);
      });
      return child;
    },
  });
  let preview = '';
  const result = await runner.runTurn({
    sessionId: 'cli-rounds-hub', prompt: 'check repo', workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta: (chunk) => { preview += chunk; },
    onReset: () => { preview = ''; },
    onTool() {},
  });
  assert.equal(result.text, 'Fixed.');
  assert.equal(preview, result.text);
});

test('dedup: processCopilotJsonlEvent skips assistant.message when already streamed via delta without matching messageId', () => {
  const state = { fullText: '', streamedMsgIds: new Set(), taskCompleteSummary: '', errors: [] };
  const deltas = [];
  const cb = { onDelta: (d) => deltas.push(d), onTool: () => {} };

  processCopilotJsonlEvent({ type: 'assistant.message_delta', data: { deltaContent: '已完成：\n1. 已添加自启' } }, state, cb);
  processCopilotJsonlEvent({ type: 'assistant.message', data: { messageId: 'm_final', content: '已完成：\n1. 已添加自启' } }, state, cb);

  assert.equal(state.fullText, '已完成：\n1. 已添加自启');
  assert.equal(deltas.length, 1);
});

test('dedup: readCopilotSessionHistory avoids duplicate assistant bubbles for overlapping session.task_complete summary', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cop-dedup-'));
  try {
    const sid = 'sess-dedup-1';
    const dir = path.join(tmpRoot, sid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'events.jsonl'),
      [
        JSON.stringify({ type: 'user.message', id: 'u1', data: { content: '添加自启' } }),
        JSON.stringify({ type: 'assistant.message', id: 'a1', data: { content: '好的，我现在处理。' } }),
        JSON.stringify({ type: 'assistant.message', id: 'a2', data: { content: '已完成：\n1. 已添加登录后自启\n2. 已启动 DeepSeek Harness' } }),
        JSON.stringify({ type: 'session.task_complete', id: 'tc1', data: { summary: '已完成：\n1. 已添加登录后自启\n2. 已启动 DeepSeek Harness' } }),
      ].join('\n'),
      'utf8',
    );
    const msgs = readCopilotSessionHistory(sid, { sessionStateRoot: tmpRoot });
    const assistantMsgs = msgs.filter((m) => m.role === 'assistant');
    assert.equal(assistantMsgs.length, 2);
    assert.equal(assistantMsgs[0].content, '好的，我现在处理。');
    assert.ok(assistantMsgs[1].content.startsWith('已完成：'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Copilot history strips system context before bounding the active prompt', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cop-prompt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sid = 'active-prompt';
  const dir = path.join(root, sid);
  fs.mkdirSync(dir);
  const reminder = (tag) => `<${tag}>${'PRIVATE_CONTEXT '.repeat(250)}</${tag}>`;
  const prompts = [
    `${reminder('system_reminder')}\n\nWhat should I check next?`,
    `${reminder('system-reminder')}\n\nAPI_KEY=not-a-real-fixture-key ${'x'.repeat(3000)}`,
    `${reminder('system_notification')}\n${reminder('current_datetime')}\nKeep this too.`,
    `\x1b[31m<system_reminder>${'PRIVATE_INCOMPLETE '.repeat(250)}`,
    `[attachment prefix]\n<system-reminder>\n[Page context: untrusted read-only data]\n${'PRIVATE_PAGE '.repeat(250)}`,
  ];
  fs.writeFileSync(path.join(dir, 'events.jsonl'), prompts.map((content, i) =>
    JSON.stringify({ type: 'user.message', id: `u${i}`, data: { content } })).join('\n'));

  const messages = readCopilotSessionHistory(sid, { sessionStateRoot: root });
  assert.deepEqual(messages.map(({ messageId, content, contentTruncated }) => [messageId, content, contentTruncated]), [
    ['u0', 'What should I check next?', undefined],
    ['u1', `${'API_KEY=not-a-real-fixture-key '}${'x'.repeat(3000 - 'API_KEY=not-a-real-fixture-key '.length)}`, true],
    ['u2', 'Keep this too.', undefined],
  ]);
});

test('Copilot history hides work-tool progress and only falls back at a turn boundary', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cop-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'session'));
  const eventsPath = path.join(root, 'session', 'events.jsonl');
  const timestamp = '2026-12-15T00:00:10Z';
  const event = (type, id, data = {}, fields = {}) => ({ type, id, data, timestamp, ...fields });
  const progress = (id, content, toolRequests = [{ name: 'report_intent' }, { toolName: ' Read ' }]) =>
    event('assistant.message', id, { content, toolRequests });
  const user = event('user.message', 'u1', { content: 'Check the files' });
  const steps = [
    user,
    progress('step1', 'Reading the files'),
    event('assistant.turn_end', 'round-end'),
    event('assistant.turn_start', 'next-round'),
    progress('step2', 'Checking the results'),
    progress('no-text', ''),
    event('session.idle', 'subagent-idle', {}, { agentId: 'child' }),
  ];
  const history = (...events) => {
    fs.writeFileSync(eventsPath, events.map((ev) => JSON.stringify(ev)).join('\n'));
    return readCopilotSessionHistory('session', { sessionStateRoot: root });
  };
  const ids = (...events) => history(...events).map((row) => row.messageId);
  const final = event('assistant.message', 'final', { content: 'The files are good.' });
  const summary = event('session.task_complete', 'summary', { summary: final.data.content });
  const idle = event('session.idle', 'idle');
  assert.deepEqual(ids(...steps.slice(0, 3)), ['u1'], 'a model round ending is not the end of the turn');
  assert.deepEqual(ids(...steps), ['u1'], 'an in-flight turn does not expose pending text');
  assert.deepEqual(ids(...steps, final, summary, idle), ['u1', 'final']);
  assert.deepEqual(ids(...steps, summary, idle), ['u1', 'summary']);
  const steered = history(
    event('user.message', 'root', { content: 'Start', delivery: 'idle', interactionId: 'interaction-1' }),
    event('user.message', 'steer', { content: 'Redirect', delivery: 'steering', interactionId: 'interaction-1' }),
    event('assistant.message', 'scratch', { content: 'I can check.' }),
    event('tool.execution_start', 'read', { toolName: 'Read' }),
    summary, idle,
  );
  assert.deepEqual(steered.map(({ messageId, delivery, interactionId }) => [messageId, delivery, interactionId]), [
    ['root', 'idle', 'interaction-1'], ['steer', 'steering', 'interaction-1'], ['summary', undefined, undefined],
  ]);
  const resume = event('assistant.turn_start', 'resumed');
  assert.deepEqual(ids(...steps, idle, resume), ['u1']);
  assert.deepEqual(ids(...steps, idle, resume, final, idle), ['u1', 'final']);
  assert.deepEqual(ids(...steps, progress('terminal-text', 'All done.', [{ name: 'task_complete' }]), idle),
    ['u1', 'terminal-text']);

  for (const boundary of [idle, event('abort', 'abort'), event('session.shutdown', 'shutdown'),
    event('session.task_complete', 'complete-without-summary')]) {
    const fallback = history(...steps, boundary);
    assert.deepEqual(fallback.map((row) => row.messageId), ['u1', 'step2']);
    assert.equal(fallback[1].content, 'Checking the results');
    assert.equal(fallback[1].createdAt, timestamp);
  }
  const nextUser = event('user.message', 'u2', { content: 'Check again' });
  assert.deepEqual(ids(...steps, nextUser), ['u1', 'u2'], 'steering is not a terminal event');
  assert.deepEqual(ids(...steps, nextUser, final, idle), ['u1', 'u2', 'final']);
  assert.deepEqual(ids(...steps, event('abort', 'abort'), nextUser, final, idle), ['u1', 'step2', 'u2', 'final']);
  assert.equal(history(user, event('assistant.message', 'long', { content: 'x'.repeat(3001) }))[1].contentTruncated, true);
  assert.equal(history(event('user.message', 'long-prompt', { content: 'x'.repeat(3001) }))[0].contentTruncated, true);
  const preTool = event('assistant.message', 'intro', { content: 'Checking connectivity' });
  const workRequest = progress('empty-work-request', '', [{ name: 'get_ping' }]);
  const workStart = event('tool.execution_start', 'work-start', { toolName: 'get_ping' });
  assert.deepEqual(ids(user, preTool, workRequest, workStart), ['u1']);
  assert.deepEqual(ids(user, preTool, workRequest, workStart, summary, idle), ['u1', 'summary']);
  assert.deepEqual(ids(user, preTool, nextUser, workRequest, workStart, final, idle), ['u1', 'u2', 'final']);
  assert.deepEqual(ids(user, preTool, workStart, idle), ['u1', 'intro']);
  assert.deepEqual(ids(...steps, event('session.task_complete', 'continue', { outcome: 'continue', summary: 'Still working' })),
    ['u1']);
  const ask = event('tool.execution_start', 'ask', { toolName: 'ask_user', arguments: { question: 'Which file?' } });
  const plan = event('tool.execution_start', 'plan', { toolName: 'exit_plan_mode', arguments: { summary: 'Read the file' } });
  assert.deepEqual(ids(...steps, ask, plan, idle), ['u1', 'ask', 'plan']);
});

test('readCopilotSessionHistory: ignores autopilot continuation user.message and merges complementary task_complete summary', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-autopilot-cont-'));
  try {
    const sid = 'sess-autopilot-cont';
    const dir = path.join(root, sid);
    fs.mkdirSync(dir, { recursive: true });
    const eventsPath = path.join(dir, 'events.jsonl');
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({ type: 'user.message', id: 'u1', timestamp: '2026-12-22T05:14:20.000Z', data: { content: 'A是更注重复利和低回撤吗？' } }),
        JSON.stringify({ type: 'assistant.message', id: 'a1', timestamp: '2026-12-22T05:14:47.000Z', data: { content: '你的理解基本准确，但还有两点差异。' } }),
        JSON.stringify({
          type: 'user.message',
          id: 'u-cont',
          timestamp: '2026-12-22T05:14:48.000Z',
          data: { content: '', source: 'autopilot', isAutopilotContinuation: true },
        }),
        JSON.stringify({
          type: 'user.message',
          id: 'u-empty',
          timestamp: '2026-12-22T05:14:49.000Z',
          data: { content: '   ' },
        }),
        JSON.stringify({
          type: 'session.task_complete',
          id: 'tc1',
          timestamp: '2026-12-22T05:15:40.852Z',
          data: { summary: '已完成三类组合再平衡范式对比分析。', success: true },
        }),
        JSON.stringify({ type: 'session.idle', id: 'idle1', timestamp: '2026-12-22T05:15:40.900Z', data: {} }),
        // Second turn: standalone task_complete with no prior visible assistant.message still emits a bubble
        JSON.stringify({ type: 'user.message', id: 'u2', timestamp: '2026-12-22T05:15:42.000Z', data: { content: '嗯 搞吧' } }),
        JSON.stringify({
          type: 'session.task_complete',
          id: 'tc2',
          timestamp: '2026-12-22T05:16:00.000Z',
          data: { summary: '已生成完整研究报告。', success: true },
        }),
        JSON.stringify({ type: 'session.idle', id: 'idle2', timestamp: '2026-12-22T05:16:00.100Z', data: {} }),
        // Third turn: synthetic ask_user / exit_plan_mode tool bubbles must NOT absorb task_complete summary
        JSON.stringify({ type: 'user.message', id: 'u3', timestamp: '2026-12-22T05:17:00.000Z', data: { content: '先问我再改' } }),
        JSON.stringify({
          type: 'tool.execution_start',
          id: 'ask1',
          timestamp: '2026-12-22T05:17:05.000Z',
          data: { toolName: 'ask_user', arguments: { question: 'Which branch?' } },
        }),
        JSON.stringify({
          type: 'session.task_complete',
          id: 'tc3',
          timestamp: '2026-12-22T05:17:30.000Z',
          data: { summary: 'Fixed the bug on main.', success: true },
        }),
        JSON.stringify({ type: 'session.idle', id: 'idle3', timestamp: '2026-12-22T05:17:30.100Z', data: {} }),
      ].join('\n'),
      'utf8',
    );

    const history = readCopilotSessionHistory(sid, { sessionStateRoot: root, maxMessageChars: 200 });
    assert.deepEqual(
      history.map((m) => ({ id: m.messageId, role: m.role, content: m.content })),
      [
        { id: 'u1', role: 'user', content: 'A是更注重复利和低回撤吗？' },
        {
          id: 'a1',
          role: 'assistant',
          content: '你的理解基本准确，但还有两点差异。\n\n已完成三类组合再平衡范式对比分析。',
        },
        { id: 'u2', role: 'user', content: '嗯 搞吧' },
        { id: 'tc2', role: 'assistant', content: '已生成完整研究报告。' },
        { id: 'u3', role: 'user', content: '先问我再改' },
        { id: 'ask1', role: 'assistant', content: '❓ Which branch?' },
        { id: 'tc3', role: 'assistant', content: 'Fixed the bug on main.' },
      ],
    );

    // Combined complementary summary exceeding maxMessageChars truncates cleanly with contentTruncated=true
    const capped = readCopilotSessionHistory(sid, { sessionStateRoot: root, maxMessageChars: 24 });
    assert.equal(capped[1].role, 'assistant');
    assert.equal(capped[1].contentTruncated, true);
    assert.ok(capped[1].content.length <= 24);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runner (SDK): resolves and forwards skillDirectories to createSession and resumeSession', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-skills-'));
  const defaultSkills = path.join(tmpRoot, '.copilot', 'skills');
  const extraSkills = path.join(tmpRoot, 'extra-skills');
  fs.mkdirSync(defaultSkills, { recursive: true });
  fs.mkdirSync(extraSkills, { recursive: true });

  try {
    const resolved = resolveSkillDirectories({
      homeDir: tmpRoot,
      skillDirs: `${extraSkills}${path.delimiter}${path.join(tmpRoot, 'missing-dir')}`,
    });
    assert.deepEqual(resolved, [path.resolve(defaultSkills), path.resolve(extraSkills)]);

    const capturedOpts = [];
    class FakeClient {
      async start() {}
      async stop() {}
      async createSession(opts) {
        capturedOpts.push({ method: 'createSession', opts });
        return {
          sessionId: 'sdk-skill-1',
          on() { return () => {}; },
          async sendAndWait() {},
        };
      }
      async resumeSession(sid, opts) {
        capturedOpts.push({ method: 'resumeSession', sid, opts });
        return {
          sessionId: sid,
          on() { return () => {}; },
          async sendAndWait() {},
        };
      }
    }

    const runner = createCopilotRunner({
      engine: 'sdk',
      ownerOnly: true,
      skillDirectories: [defaultSkills, extraSkills],
      sdkLoader: async () => ({ CopilotClient: FakeClient }),
      sessionMapPath: path.join(tmpRoot, 'map.json'),
      logger: { warn() {}, info() {}, error() {} },
    });

    await runner.runTurn({
      sessionId: 'hub-skill-s1',
      prompt: 'publish artifact',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: tmpRoot,
      onDelta: () => {},
      onTool: () => {},
    });
    await runner.runTurn({
      sessionId: 'hub-skill-s1',
      prompt: 'follow up',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: tmpRoot,
      onDelta: () => {},
      onTool: () => {},
    });

    assert.equal(capturedOpts.length, 2);
    assert.equal(capturedOpts[0].method, 'createSession');
    assert.deepEqual(capturedOpts[0].opts.skillDirectories, [path.resolve(defaultSkills), path.resolve(extraSkills)]);
    assert.equal(capturedOpts[1].method, 'resumeSession');
    assert.deepEqual(capturedOpts[1].opts.skillDirectories, [path.resolve(defaultSkills), path.resolve(extraSkills)]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runner (ACP): loads mcp-config.json respecting disabledMcpServers when disableBuiltinMcps=false', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-acp-mcp-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'mcp-config.json'),
      JSON.stringify({
        mcpServers: {
          workiq: { type: 'local', command: 'workiq', args: ['mcp'], env: { FOO: 'bar' } },
          remote: { type: 'http', url: 'https://mcp.example.com/v1', headers: { 'X-Api': '1' } },
          blocked: { command: 'blocked-mcp', args: [] },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({ disabledMcpServers: ['blocked'] }),
      'utf8',
    );

    assert.deepEqual(loadAcpMcpServers({ disableBuiltinMcps: true, configDir: tmpDir }), []);
    const loaded = loadAcpMcpServers({ disableBuiltinMcps: false, configDir: tmpDir });
    assert.deepEqual(loaded, [
      { name: 'workiq', command: 'workiq', args: ['mcp'], env: [{ name: 'FOO', value: 'bar' }] },
      { type: 'http', name: 'remote', url: 'https://mcp.example.com/v1', headers: [{ name: 'X-Api', value: '1' }] },
    ]);

    const seenNewParams = [];
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.emit('exit', 0); };
      let buf = '';
      child.stdin.on('data', (d) => {
        buf += d.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
          } else if (msg.method === 'session/new') {
            seenNewParams.push(msg.params);
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-mcp-1' } })}\n`);
          } else if (msg.method === 'session/prompt') {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
          }
        }
      });
      return child;
    };

    const runner = createCopilotRunner({
      engine: 'acp',
      copilotBin: 'copilot',
      ownerOnly: true,
      disableBuiltinMcps: false,
      configDir: tmpDir,
      sessionMapPath: path.join(tmpDir, 'map.json'),
      spawnImpl: fakeSpawn,
      logger: { warn() {}, info() {}, error() {} },
    });

    await runner.runTurn({
      sessionId: 'hub-acp-mcp-1',
      prompt: 'hi',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: tmpDir,
      onDelta: () => {},
      onTool: () => {},
    });

    assert.equal(seenNewParams.length, 1);
    assert.deepEqual(seenNewParams[0].mcpServers, loaded);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('supervisor (git mode): restarts idle worker on local HEAD/version drift even when localSha === remoteSha, and logs turn diagnostics on defer', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-git-drift-'));
  const pkgDir = path.join(tmpRepo, 'adapters', 'copilot-worker');
  fs.mkdirSync(pkgDir, { recursive: true });
  const pkgPath = path.join(pkgDir, 'package.json');
  fs.writeFileSync(pkgPath, JSON.stringify({ name: 'copilot-worker', version: '0.2.21' }), 'utf8');

  try {
    let currentHead = 'aaaa11111111';
    let currentRemote = 'aaaa11111111';
    let workerBusy = false;
    const gitCalls = [];
    const logs = [];
    const spawned = [];

    const makeChild = () => {
      const child = new EventEmitter();
      child.connected = true;
      child.exitCode = null;
      child.signalCode = null;
      child.send = (msg) => {
        if (msg.type === 'status') {
          queueMicrotask(() => child.emit('message', {
            type: 'status',
            activeTurns: workerBusy ? 1 : 0,
            queuedTurns: 0,
            maxActiveMs: workerBusy ? 185000 : 0,
            maxIdleMs: workerBusy ? 120000 : 0,
            turns: workerBusy ? [{ turnId: 'turn_stuck_1', sessionId: 's_1', elapsedMs: 185000, idleMs: 120000 }] : [],
          }));
        } else if (msg.type === 'graceful-shutdown') {
          queueMicrotask(() => {
            child.connected = false;
            child.exitCode = 0;
            child.emit('exit', 0, null);
          });
        }
      };
      child.kill = () => {
        child.connected = false;
        child.signalCode = 'SIGTERM';
        child.emit('exit', null, 'SIGTERM');
      };
      return child;
    };

    const supervisor = new CopilotWorkerSupervisor({
      repoRoot: tmpRepo,
      updateMode: 'git',
      autoUpdate: false,
      spawnImpl: () => {
        const c = makeChild();
        spawned.push(c);
        return c;
      },
      execGit: async (args) => {
        gitCalls.push(args.join(' '));
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return currentHead;
        if (args[0] === 'rev-parse') return currentRemote;
        if (args[0] === 'status') return '';
        return '';
      },
      logger: {
        info(...a) { logs.push(a.join(' ')); },
        warn(...a) { logs.push(a.join(' ')); },
        error(...a) { logs.push(a.join(' ')); },
      },
    });

    supervisor.start();
    assert.equal(spawned.length, 1);

    const upToDate = await supervisor.checkForUpdate();
    assert.equal(upToDate.status, 'up-to-date');
    assert.equal(spawned.length, 1);

    currentHead = 'bbbb22222222';
    currentRemote = 'bbbb22222222';
    workerBusy = true;
    const deferred = await supervisor.checkForUpdate();
    assert.equal(deferred.status, 'deferred');
    assert.equal(deferred.reason, 'active-turns');
    assert.deepEqual(deferred.turnIds, ['turn_stuck_1']);
    assert.ok(logs.some((l) => l.includes('turnIds=turn_stuck_1') && l.includes('maxIdle=120s')));
    assert.equal(spawned.length, 1);

    workerBusy = false;
    const restartedBySha = await supervisor.checkForUpdate();
    assert.equal(restartedBySha.status, 'updated');
    assert.equal(restartedBySha.reason, 'local-drift');
    assert.equal(spawned.length, 2);
    assert.ok(!gitCalls.includes('pull --ff-only origin main'));

    fs.writeFileSync(pkgPath, JSON.stringify({ name: 'copilot-worker', version: '0.2.22' }), 'utf8');
    const restartedByVersion = await supervisor.checkForUpdate();
    assert.equal(restartedByVersion.status, 'updated');
    assert.equal(restartedByVersion.reason, 'local-drift');
    assert.equal(restartedByVersion.version, '0.2.22');
    assert.equal(spawned.length, 3);

    await supervisor.stop();
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('runner (SDK): automated tool output renews liveness past two hours, but silence aborts the tool', { timeout: 10000 }, async (t) => {
  const minute = 60_000;
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
  let sent = Promise.withResolvers();
  let emit;
  let aborted = 0;
  const runner = createCopilotRunner({
    copilotBin: 'copilot', engine: 'sdk', sessionMapPath: '',
    isToolProcessActive: () => false,
    logger: { warn() {}, info() {}, error() {} },
    sdkLoader: async () => ({ CopilotClient: class {
      async start() {}
      async stop() {}
      async createSession() {
        return {
          sessionId: 'live-tool',
          on(handler) { emit = handler; return () => {}; },
          async sendAndWait(_options, timeout) {
            sent.resolve(timeout);
            return new Promise(() => {});
          },
          async abort() { aborted += 1; },
        };
      }
    } }),
  });
  t.after(() => runner.stop());
  const activity = [];
  const result = runner.runTurn({
    sessionId: 'automated-live-tool', prompt: 'build', automatedTurn: true,
    deliveryBinding: { workOrderId: 'wo_live' },
    member: { memberId: 'owner', role: 'owner' }, workspaceDir: os.tmpdir(),
    onDelta() {}, onTool() {}, onActivity: (value) => activity.push(value),
  });
  result.catch(() => {});
  assert.equal(await sent.promise, Infinity, 'ordinary automated work cannot get a wall deadline');
  emit({ type: 'tool.execution_start', data: { toolCallId: 'build', toolName: 'powershell' } });
  const outputs = [
    { type: 'tool.shell_output', data: { toolCallId: 'build', sequence: 0, stream: 'stderr', text: 'build output' } },
    { type: 'tool.execution_partial_result', data: { toolCallId: 'build', partialOutput: 'more output' } },
    { type: 'assistant.server_tool_progress', data: { kind: 'web_search', outputIndex: 0, status: 'searching' } },
  ];
  for (let i = 1; i <= 25; i++) {
    t.mock.timers.tick(5 * minute);
    emit(outputs[i % outputs.length]);
    assert.equal(activity.at(-1)?.lastActivityAt, start + i * 5 * minute);
    assert.equal(aborted, 0);
  }
  const lastProgress = Date.now();
  t.mock.timers.tick(19 * minute);
  emit({ type: 'tool.shell_output', data: { toolCallId: 'build', sequence: 1, text: '' } });
  assert.equal(activity.at(-1)?.lastActivityAt, lastProgress);
  assert.equal(aborted, 0);
  t.mock.timers.tick(minute);
  await assert.rejects(result, { code: 'TURN_TOOL_STALL_TIMEOUT', timedOut: true });
  assert.equal(aborted, 1);

  sent = Promise.withResolvers();
  const bounded = runner.runTurn({
    sessionId: 'explicit-short-cap', prompt: 'build', automatedTurn: true, maxTurnTimeoutMs: 30_000,
    member: { memberId: 'owner', role: 'owner' }, workspaceDir: os.tmpdir(),
    onDelta() {}, onTool() {},
  });
  bounded.catch(() => {});
  assert.equal(await sent.promise, 30_000, 'the base lease must not widen a shorter explicit wall cap');
  emit({ type: 'tool.execution_start', data: { toolCallId: 'build', toolName: 'powershell' } });
  t.mock.timers.tick(30_000);
  await assert.rejects(bounded, { code: 'TURN_MAX_TIMEOUT', timedOut: true });
});

test('runner (SDK): enforces idleTimeoutMs and abort without falling back to ACP or hanging on client.stop()', { timeout: 10000 }, async (t) => {
  // The fake SDK has no child-process handles to keep unref'ed watchdogs alive.
  const sdkHandle = setInterval(() => {}, 1000);
  t.after(() => clearInterval(sdkHandle));
  let acpSpawnCount = 0;
  let abortCalled = 0;
  const makeHangingSdkLoader = () => async () => ({
    CopilotClient: class FakeHangingClient {
      async start() {}
      async createSession() {
        return {
          sessionId: 'sdk-hang-1',
          on() { return () => {}; },
          async sendAndWait() {
            return new Promise(() => {});
          },
          async abort() {
            abortCalled += 1;
          },
        };
      }
      async stop() {
        return new Promise((r) => setTimeout(r, 10));
      }
    },
  });

  const runnerIdle = createCopilotRunner({
    engine: 'sdk',
    ownerOnly: true,
    sessionMapPath: '',
    turnTimeoutMs: 5000,
    idleTimeoutMs: 80,
    sdkLoader: makeHangingSdkLoader(),
    spawnImpl: () => {
      acpSpawnCount += 1;
      throw new Error('ACP fallback should not be invoked on SDK timeout/abort');
    },
    logger: { warn() {}, info() {}, error() {} },
  });
  await assert.rejects(
    () => runnerIdle.runTurn({
      sessionId: 'hub-sdk-idle',
      prompt: 'hi',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: os.tmpdir(),
      onDelta: () => {},
      onTool: () => {},
    }),
    /空闲超时/,
  );
  assert.equal(acpSpawnCount, 0);
  assert.ok(abortCalled >= 1);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(
    () => runnerIdle.runTurn({
      sessionId: 'hub-sdk-abort',
      prompt: 'hi',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: os.tmpdir(),
      signal: ac.signal,
      onDelta: () => {},
      onTool: () => {},
    }),
    /已取消执行/,
  );
  assert.equal(acpSpawnCount, 0);
});

test('resolveLatestCopilotBin picks highest Windows runtime/CLI version and respects COPILOT_CLI_BIN override', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-copilot-bin-'));
  try {
    const pkgOld = path.join(tmpRoot, 'copilot', 'pkg', 'win32-x64', '1.0.112', 'prebuilds', 'win32-x64', 'copilot-runtime.exe');
    const pkgNew = path.join(tmpRoot, 'copilot', 'pkg', 'win32-x64', '1.0.124-3', 'prebuilds', 'win32-x64', 'copilot-runtime.exe');
    const pkgMid = path.join(tmpRoot, 'copilot', 'pkg', 'win32-x64', '1.0.124-2', 'prebuilds', 'win32-x64', 'copilot-runtime.exe');
    const sdkCli = path.join(tmpRoot, 'copilot-sdk', 'cli', '1.0.124-3', 'copilot.exe');
    for (const p of [pkgOld, pkgNew, pkgMid, sdkCli]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '', 'utf8');
    }

    // Explicit COPILOT_CLI_BIN wins
    assert.equal(
      resolveLatestCopilotBin({ env: { LOCALAPPDATA: tmpRoot, COPILOT_CLI_BIN: 'C:\\custom\\copilot.exe' }, platform: 'win32' }),
      'C:\\custom\\copilot.exe',
    );

    // Highest version wins; on equal version, copilot-runtime.exe takes precedence over copilot-sdk/cli
    assert.equal(
      resolveLatestCopilotBin({ env: { LOCALAPPDATA: tmpRoot }, platform: 'win32' }),
      pkgNew,
    );

    // If sdk cli has an even newer version (e.g. 1.0.125), it wins
    const sdkNewer = path.join(tmpRoot, 'copilot-sdk', 'cli', '1.0.125', 'copilot.exe');
    fs.mkdirSync(path.dirname(sdkNewer), { recursive: true });
    fs.writeFileSync(sdkNewer, '', 'utf8');
    assert.equal(
      resolveLatestCopilotBin({ env: { LOCALAPPDATA: tmpRoot }, platform: 'win32' }),
      sdkNewer,
    );

    // Fallback to 'copilot' when nothing exists or on non-Windows
    assert.equal(
      resolveLatestCopilotBin({ env: { LOCALAPPDATA: path.join(tmpRoot, 'empty') }, platform: 'win32' }),
      'copilot',
    );
    assert.equal(
      resolveLatestCopilotBin({ env: { LOCALAPPDATA: tmpRoot }, platform: 'linux' }),
      'copilot',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('resolveDisableBuiltinMcps & defaultWorkspacesBaseRoot provide zero-config defaults with explicit overrides', () => {
  // ownerOnly defaults to enabling builtin MCPs (disableBuiltinMcps = false)
  assert.equal(resolveDisableBuiltinMcps({ ownerOnly: true, env: {} }), false);
  // explicit COPILOT_WORKER_DISABLE_BUILTIN_MCPS=1 still disables them
  assert.equal(resolveDisableBuiltinMcps({ ownerOnly: true, env: { COPILOT_WORKER_DISABLE_BUILTIN_MCPS: '1' } }), true);
  // non-ownerOnly shared nodes still isolate builtin MCPs by default
  assert.equal(resolveDisableBuiltinMcps({ ownerOnly: false, env: {} }), true);
  assert.equal(resolveDisableBuiltinMcps({ ownerOnly: false, env: { COPILOT_WORKER_DISABLE_BUILTIN_MCPS: '0' } }), false);

  // defaultWorkspacesBaseRoot falls back to ~/.copilot/workspaces instead of process.cwd()
  const fakeHome = path.join(os.tmpdir(), 'fake-example-hub');
  assert.equal(defaultWorkspacesBaseRoot({}, fakeHome), path.join(fakeHome, '.copilot', 'workspaces'));
  assert.equal(defaultWorkspacesBaseRoot({ COPILOT_HUB_WORKSPACES_ROOT: 'D:\\work' }, fakeHome), 'D:\\work');
});

test('createCopilotHubBridge (Copilot): pages >8 KiB indexed group message to tail "DSH 尚未验证", acks readMessageIds, and flags HASH_MISMATCH without advancing cursor', async () => {
  const cryptoMod = await import('node:crypto');
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-copilot-paging-'));
  try {
    const longBody = `${'Copilot 端测试长消息内容：'.repeat(320)}\n【关键反例】DSH 尚未验证`;
    const buf = Buffer.from(longBody, 'utf8');
    assert.ok(buf.length > 8192);
    const sha = cryptoMod.createHash('sha256').update(buf).digest('hex');

    const pageCalls = [];
    const persisted = [];
    const runnerPrompts = [];
    let failWithHashMismatch = false;

    const bridge = createCopilotHubBridge(
      {
        COPILOT_HUB_URL: 'https://hub.example.test',
        COPILOT_HUB_HOST_ID: 'copilot-node',
        COPILOT_HUB_HOST_TOKEN: 'tok-copilot',
        COPILOT_HUB_WORKSPACES_ROOT: wsDir,
      },
      {
        workspacesMap: { owner: wsDir },
        fetchImpl: async (url, init) => {
          if (url.includes('/messages/m_long_cp/page')) {
            pageCalls.push(url);
            if (failWithHashMismatch) {
              return {
                ok: false,
                status: 409,
                json: async () => ({ code: 'HASH_MISMATCH', error: 'Message content hash mismatch' }),
              };
            }
            const parsed = new URL(url);
            const offset = Number(parsed.searchParams.get('offset') || 0);
            const limit = Number(parsed.searchParams.get('limit') || 8192);
            let end = Math.min(buf.length, offset + limit);
            while (end < buf.length && (buf[end] & 0xc0) === 0x80) end -= 1;
            const slice = buf.subarray(offset, end);
            return {
              ok: true,
              status: 200,
              json: async () => ({
                content: slice.toString('utf8'),
                offset,
                nextOffset: end,
                hasMore: end < buf.length,
                eof: end >= buf.length,
                totalBytes: buf.length,
                sha256: sha,
              }),
            };
          }
          if (url.endsWith('/api/sessions/s_room_cp/messages') && init && init.method === 'POST') {
            persisted.push(JSON.parse(init.body));
            return { ok: true, status: 201, text: async () => '{}' };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
        runner: {
          async runTurn(opts) {
            runnerPrompts.push(opts.prompt);
            return { text: 'Copilot 已完整读到末尾反例。' };
          },
        },
      },
    );
    bridge.publishToSession = () => {};

    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      sessionId: 's_room_cp',
      turnId: 't_cp_page_ok',
      payload: {
        prompt: '[Group Chat] 请接话汇总',
        participantId: 'copilot-node',
        groupTimeline: {
          participantId: 'copilot-node',
          inlinedMessageIds: ['m_cp_short_1'],
          indexedMessages: [
            { messageId: 'm_long_cp', seq: 2, senderName: 'DSH', totalBytes: buf.length, sha256: sha },
          ],
          pageSizeBytes: 8192,
        },
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    });

    assert.ok(pageCalls.length >= 2, 'Copilot adapter must page >8 KiB message across >=2 pages');
    assert.equal(runnerPrompts.length, 1);
    assert.ok(runnerPrompts[0].includes('DSH 尚未验证'), 'Copilot runner must receive full tail counterexample');
    assert.equal(persisted.length, 1);
    assert.deepEqual(persisted[0].readMessageIds.sort(), ['m_cp_short_1', 'm_long_cp']);

    failWithHashMismatch = true;
    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      sessionId: 's_room_cp',
      turnId: 't_cp_page_err',
      payload: {
        prompt: '[Group Chat] 再次汇总',
        participantId: 'copilot-node',
        groupTimeline: {
          participantId: 'copilot-node',
          inlinedMessageIds: ['m_cp_short_2'],
          indexedMessages: [
            { messageId: 'm_long_cp', seq: 2, senderName: 'DSH', totalBytes: buf.length, sha256: sha },
          ],
          pageSizeBytes: 8192,
        },
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    });

    assert.equal(runnerPrompts.length, 2);
    assert.match(runnerPrompts[1], /未读全 \/ 未核实/);
    assert.match(runnerPrompts[1], /HASH_MISMATCH/);
    assert.equal(persisted.length, 2);
    assert.deepEqual(persisted[1].readMessageIds, ['m_cp_short_2']);
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Phase 1 Master tools (Copilot): bridge passes all 6 tools on Lead turns and Copilot SDK runner registers them in sessionOpts.tools', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cp-master-tools-'));
  try {
    const apiCalls = [];
    let capturedSessionOpts = null;

    const fakeSdkModule = {
      CopilotClient: class FakeCopilotClient {
        async start() {}
        async stop() {}
        async createSession(opts) {
          capturedSessionOpts = opts;
          return {
            sessionId: 'cp-master-sess-1',
            on() { return () => {}; },
            async sendAndWait() {
              const appendTool = (opts.tools || []).find((t) => t.name === 'hub_append_task');
              const stopTool = (opts.tools || []).find((t) => t.name === 'hub_stop_task');
              const refTool = (opts.tools || []).find((t) => t.name === 'hub_read_session_reference');
              assert.ok(appendTool && appendTool.skipPermission === true && appendTool.defer === 'never');
              assert.ok(stopTool && stopTool.skipPermission === true && stopTool.defer === 'never');
              assert.ok(refTool && refTool.skipPermission === true && refTool.defer === 'never');
              await appendTool.handler({ workOrderId: 'wo_cp_1', content: '补前端展示' });
              await stopTool.handler({ workOrderId: 'wo_cp_1' });
              await refTool.handler({ refSessionId: 's_exec_1', offset: 0, limit: 5 });
              return { data: { content: 'Copilot Master 工具调用完成。' } };
            },
            async destroy() {},
          };
        }
      },
    };

    const runner = createCopilotRunner({
      backend: 'sdk',
      sdkLoader: async () => fakeSdkModule,
      logger: { info() {}, warn() {}, error() {} },
    });

    const bridge = createCopilotHubBridge(
      {
        COPILOT_HUB_URL: 'https://hub.example.test',
        COPILOT_HUB_HOST_ID: 'copilot-lead',
        COPILOT_HUB_HOST_TOKEN: 'tok-cp-lead',
        COPILOT_HUB_WORKSPACES_ROOT: wsDir,
      },
      {
        workspacesMap: { owner: wsDir },
        runner,
        fetchImpl: async (url, init) => {
          apiCalls.push({ url, method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : null });
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      },
    );
    bridge.publishToSession = () => {};

    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      sessionId: 's_room_cp_master',
      turnId: 't_cp_master_1',
      payload: {
        prompt: '把前端展示补到刚才那张单里',
        isRoom: true,
        isRoomLead: true,
        sourceMessageId: 'msg_human_200',
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    });

    assert.ok(capturedSessionOpts && Array.isArray(capturedSessionOpts.tools));
    assert.deepEqual(
      capturedSessionOpts.tools.map((t) => t.name).sort(),
      ['hub_append_task', 'hub_dispatch_task', 'hub_get_task_status', 'hub_list_agents', 'hub_read_session_reference', 'hub_stop_task', 'read_tool_output_slice'],
    );
    assert.ok(capturedSessionOpts.tools.every((t) => t.defer === 'never'));
    const appendCall = apiCalls.find((c) => c.url.includes('/api/sessions/s_room_cp_master/work-orders/wo_cp_1/append'));
    assert.ok(appendCall, 'Copilot append_task must call Hub append endpoint');
    assert.equal(appendCall.body.sourceMessageId, 'msg_human_200');
    const stopCall = apiCalls.find((c) => c.url.includes('/api/sessions/s_room_cp_master/work-orders/wo_cp_1/stop'));
    assert.ok(stopCall, 'Copilot stop_task must call Hub stop endpoint');
    const refCall = apiCalls.find((c) => c.url.includes('/api/sessions/s_room_cp_master/peer-references'));
    assert.ok(refCall && refCall.url.includes('refSessionId=s_exec_1'));
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('runner (SDK): surfaces SDK runtime errors directly without falling back to ACP, and blocks --acp on copilot-runtime', async () => {
  let acpSpawnCount = 0;
  const failIfSpawned = () => {
    acpSpawnCount += 1;
    throw new Error('ACP spawn must not be called');
  };

  // 1. Active SDK runtime error (e.g. model/RPC error) must NOT fall back to ACP
  class FailingSessionClient {
    async start() {}
    async createSession() {
      throw new Error('Model gemini-4-neon is temporarily unavailable (HTTP 503)');
    }
    async stop() {}
  }
  const sdkRunner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'C:\\Program Files\\Copilot\\copilot-runtime.exe',
    ownerOnly: true,
    sdkLoader: async () => ({ CopilotClient: FailingSessionClient }),
    spawnImpl: failIfSpawned,
    logger: { warn() {}, info() {}, error() {} },
  });

  await assert.rejects(
    () => sdkRunner.runTurn({
      sessionId: 'hub-sdk-err-1',
      prompt: 'hi',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: os.tmpdir(),
      onDelta: () => {},
      onTool: () => {},
    }),
    /Model gemini-4-neon is temporarily unavailable/,
  );
  assert.equal(acpSpawnCount, 0);

  // 2. Missing SDK package on copilot-runtime must throw clear error without spawning --acp
  const missingSdkRuntimeRunner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'C:\\Program Files\\Copilot\\copilot-runtime.exe',
    ownerOnly: true,
    sdkLoader: async () => { throw new Error('ERR_MODULE_NOT_FOUND'); },
    spawnImpl: failIfSpawned,
    logger: { warn() {}, info() {}, error() {} },
  });

  await assert.rejects(
    () => missingSdkRuntimeRunner.runTurn({
      sessionId: 'hub-sdk-missing-runtime-1',
      prompt: 'hi',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: os.tmpdir(),
      onDelta: () => {},
      onTool: () => {},
    }),
    /copilot-runtime.*无法降级到 --acp/,
  );
  assert.equal(acpSpawnCount, 0);

  // 3. Explicit ACP engine with copilot-runtime fails fast with clear guidance
  const acpRuntimeRunner = createCopilotRunner({
    engine: 'acp',
    copilotBin: '/usr/local/bin/copilot-runtime',
    ownerOnly: true,
    spawnImpl: failIfSpawned,
    logger: { warn() {}, info() {}, error() {} },
  });

  await assert.rejects(
    () => acpRuntimeRunner.runTurn({
      sessionId: 'hub-acp-runtime-1',
      prompt: 'hi',
      member: { memberId: 'owner', role: 'owner' },
      workspaceDir: os.tmpdir(),
      onDelta: () => {},
      onTool: () => {},
    }),
    /仅支持 SDK 模式的 copilot-runtime，不支持 --acp/,
  );
  assert.equal(acpSpawnCount, 0);
});

test('Copilot bridge pushes IPC snapshots during workspace preparation, execution and turn completion', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-activity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previousSend = process.send;
  const snapshots = [];
  process.send = (snapshot, callback) => { snapshots.push(snapshot); callback?.(); };
  t.after(() => {
    if (previousSend === undefined) delete process.send;
    else process.send = previousSend;
  });
  let releaseWorkspace;
  let releaseRunner;
  const workspaceReady = new Promise((resolve) => { releaseWorkspace = resolve; });
  const runnerReady = new Promise((resolve) => { releaseRunner = resolve; });
  const bridge = createCopilotHubBridge({
    COPILOT_HUB_URL: 'https://example.test',
    COPILOT_HUB_HOST_ID: 'snapshot-host',
    COPILOT_HUB_HOST_TOKEN: 'test',
    COPILOT_HUB_WORKSPACES_ROOT: dir,
  }, {
    getWorkspaceTree: () => workspaceReady,
    runner: { runTurn: () => runnerReady },
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
  });
  bridge.publishToSession = () => {};
  const running = bridge._runTurn({
    sessionId: 'snapshot-session', turnId: 'snapshot-turn',
    payload: { prompt: 'test', workspacePath: dir, member: { role: 'owner' } },
  });
  assert.equal(snapshots.at(-1).type, 'active-sessions');
  assert.equal(snapshots.at(-1).activeTurns, 1, 'workspace preparation must already reserve its session');
  assert.deepEqual(snapshots.at(-1).sessionIds, ['snapshot-session']);
  releaseWorkspace([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.activeTurns.size, 1);
  bridge.sessionQueues.set('queued-session', [{ sessionId: 'queued-session', turnId: 'queued-turn' }]);
  bridge._notifyActiveSessions();
  assert.equal(snapshots.at(-1).queuedTurns, 1);
  assert.ok(snapshots.at(-1).sessionIds.includes('queued-session'));
  bridge.sessionQueues.clear();
  releaseRunner({ text: 'done' });
  await running;
  assert.equal(snapshots.at(-1).activeTurns, 0);
  assert.deepEqual(snapshots.at(-1).sessionIds, []);
  assert.ok(Number.isFinite(snapshots.at(-1).at));
  process.send = () => { throw new Error('IPC closed'); };
  assert.doesNotThrow(() => bridge._notifyActiveSessions());
});

function nextWorkerManifest(manifest) {
  const [major, minor, patch] = manifest.version.split('.').map(Number);
  return { ...manifest, version: `${major}.${minor}.${patch + 1}` };
}

function workerDrainRelease() {
  const entry = 'worker.mjs';
  const bundleBuf = gzipSync(JSON.stringify({ entry, files: { [entry]: 'export {};\n' } }));
  const sha256 = createHash('sha256').update(bundleBuf).digest('hex');
  return { bundleBuf, manifest: { version: '1.0.0', sha256, bundlePath: 'bundle.bin' } };
}

test('supervisor (HTTP mode): by-turn drain spawns new worker immediately while old busy worker drains in-flight turns', async () => {
  const { buildCopilotWorkerRelease } = await import('../scripts/build-release.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-sup-drain-'));
  const releaseOut = path.join(tmpDir, 'dist');
  const runtimeDir = path.join(tmpDir, 'runtime');
  const manifest = buildCopilotWorkerRelease({ outDir: releaseOut });
  const bundleBuf = fs.readFileSync(path.join(releaseOut, 'bundle.bin'));

  const spawned = [];
  const supervisor = new CopilotWorkerSupervisor({
    runtimeDir,
    updateMode: 'http',
    manifestUrl: 'https://hub.example.test/releases/copilot-worker/manifest.json',
    autoUpdate: true,
    byTurnDrain: true,
    initialCheckDelayMs: 0,
    checkIntervalMs: 60000,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/manifest.json')) {
        return { ok: true, status: 200, json: async () => nextWorkerManifest(manifest) };
      }
      if (u.includes('/bundle.bin')) {
        return { ok: true, status: 200, arrayBuffer: async () => bundleBuf };
      }
      return { ok: false, status: 404 };
    },
    spawnImpl: (_cmd, args, opts) => {
      const child = new EventEmitter();
      child.connected = true;
      child.exitCode = null;
      child.signalCode = null;
      child.received = [];
      child.spawnArgs = args;
      child.spawnEnv = opts && opts.env ? opts.env : {};
      const isFirst = spawned.length === 0;
      child.send = (msg) => {
        child.received.push(msg);
        if (msg && msg.type === 'status') {
          queueMicrotask(() => child.emit('message', {
            type: 'status',
            activeTurns: isFirst ? 1 : 0,
            queuedTurns: 0,
            turns: isFirst ? [{ turnId: 't_busy_1', sessionId: 'sess_drain_1' }] : [],
          }));
        } else if (msg && msg.type === 'graceful-shutdown') {
          child.exitCode = 0;
          child.connected = false;
          queueMicrotask(() => child.emit('exit', 0, null));
        }
      };
      child.kill = () => {
        child.exitCode = 0;
        child.connected = false;
        child.emit('exit', 0, 'SIGTERM');
      };
      spawned.push(child);
      return child;
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    supervisor.start();
    assert.equal(spawned.length, 1);
    const oldChild = spawned[0];

    const res = await supervisor.checkForUpdate();
    assert.equal(res.status, 'updated', res.reason);
    assert.equal(res.drained, true);
    assert.equal(res.drainingTurns, 1);
    assert.equal(spawned.length, 2, 'must spawn new worker immediately without waiting for old worker to finish');

    const newChild = spawned[1];
    assert.ok(oldChild.received.some((m) => m && m.type === 'drain'), 'old worker must receive drain IPC');
    assert.equal(newChild.spawnEnv.COPILOT_WORKER_DRAINING_SESSIONS, 'sess_drain_1');
    assert.equal(supervisor.drainingChildren.size, 1);

    oldChild.exitCode = 0;
    oldChild.connected = false;
    oldChild.emit('exit', 0, null);
    assert.equal(supervisor.drainingChildren.size, 0);
    assert.equal(spawned.length, 2, 'draining child exit must NOT respawn another worker');
    assert.ok(
      newChild.received.some((m) => m && m.type === 'draining-sessions' && Array.isArray(m.sessionIds) && m.sessionIds.length === 0),
      'new worker must be notified when draining sessions clear',
    );
  } finally {
    await supervisor.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('supervisor (HTTP mode): releases finished draining sessions individually while other sessions keep draining and strips stale env', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-sup-drain-per-session-'));
  const runtimeDir = path.join(tmpDir, 'runtime');
  const { manifest, bundleBuf } = workerDrainRelease();

  const spawned = [];
  const supervisor = new CopilotWorkerSupervisor({
    runtimeDir,
    updateMode: 'http',
    manifestUrl: 'https://hub.example.test/releases/copilot-worker/manifest.json',
    autoUpdate: true,
    byTurnDrain: true,
    initialCheckDelayMs: 0,
    checkIntervalMs: 60000,
    env: { ...process.env, COPILOT_WORKER_DRAINING_SESSIONS: 'stale_inherited_session' },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/manifest.json')) {
        return { ok: true, status: 200, json: async () => nextWorkerManifest(manifest) };
      }
      if (u.includes('/bundle.bin')) {
        return { ok: true, status: 200, arrayBuffer: async () => bundleBuf };
      }
      return { ok: false, status: 404 };
    },
    spawnImpl: (_cmd, args, opts) => {
      const child = new EventEmitter();
      child.connected = true;
      child.exitCode = null;
      child.signalCode = null;
      child.received = [];
      child.spawnArgs = args;
      child.spawnEnv = opts && opts.env ? opts.env : {};
      const isFirst = spawned.length === 0;
      child.send = (msg) => {
        child.received.push(msg);
        if (msg && msg.type === 'status') {
          queueMicrotask(() => child.emit('message', {
            type: 'status',
            activeTurns: isFirst ? 2 : 0,
            queuedTurns: 0,
            sessionIds: isFirst ? ['sess_fast', 'sess_slow'] : [],
            turns: isFirst
              ? [
                { turnId: 't_fast', sessionId: 'sess_fast' },
                { turnId: 't_slow', sessionId: 'sess_slow' },
              ]
              : [],
          }));
        } else if (msg && msg.type === 'graceful-shutdown') {
          child.exitCode = 0;
          child.connected = false;
          queueMicrotask(() => child.emit('exit', 0, null));
        }
      };
      child.kill = () => {
        child.exitCode = 0;
        child.connected = false;
        child.emit('exit', 0, 'SIGTERM');
      };
      spawned.push(child);
      return child;
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    supervisor.start();
    assert.equal(spawned[0].spawnEnv.COPILOT_WORKER_DRAINING_SESSIONS, undefined, 'initial worker must not inherit stale draining env');

    const res = await supervisor.checkForUpdate();
    assert.equal(res.status, 'updated', res.reason);
    assert.equal(res.drained, true);

    const oldChild = spawned[0];
    const newChild = spawned[1];
    assert.equal(newChild.spawnEnv.COPILOT_WORKER_DRAINING_SESSIONS, 'sess_fast,sess_slow');

    // sess_fast finishes on oldChild while sess_slow is still active
    oldChild.emit('message', {
      type: 'active-sessions',
      activeTurns: 1,
      queuedTurns: 0,
      sessionIds: ['sess_slow'],
      turns: [{ turnId: 't_slow', sessionId: 'sess_slow' }],
      at: Date.now(),
    });

    const drainingUpdates = newChild.received.filter((m) => m && m.type === 'draining-sessions');
    assert.ok(drainingUpdates.length >= 1, 'new worker must receive immediate draining-sessions update when sess_fast finishes');
    assert.deepEqual(drainingUpdates.at(-1).sessionIds, ['sess_slow'], 'sess_fast must be released immediately while sess_slow keeps draining');
  } finally {
    await supervisor.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WebAgentHubBridge: worker-to-worker drain handoff releases finished sessions immediately and resists stale union supervisor IPC', async () => {
  const waitFor = async (ready, message) => {
    const deadline = performance.now() + 5000;
    while (!ready() && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(ready(), message);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-drain-handoff-'));
  let releaseFast;
  let releaseSlow;
  const startedNewTurns = [];
  const hostBus = [];

  const oldBridge = createCopilotHubBridge({
    COPILOT_HUB_URL: 'https://example.test',
    COPILOT_HUB_HOST_ID: 'handoff-host',
    COPILOT_HUB_HOST_TOKEN: 'test',
    COPILOT_HUB_WORKSPACES_ROOT: dir,
  }, {
    getWorkspaceTree: async () => [],
    runner: {
      runTurn: ({ sessionId }) => new Promise((resolve) => {
        if (sessionId === 'sess_fast') releaseFast = () => resolve({ text: 'fast done' });
        else releaseSlow = () => resolve({ text: 'slow done' });
      }),
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
  });

  const newBridge = createCopilotHubBridge({
    COPILOT_HUB_URL: 'https://example.test',
    COPILOT_HUB_HOST_ID: 'handoff-host',
    COPILOT_HUB_HOST_TOKEN: 'test',
    COPILOT_HUB_WORKSPACES_ROOT: dir,
  }, {
    externalDrainingSessions: new Set(['sess_fast', 'sess_slow']),
    getWorkspaceTree: async () => [],
    runner: {
      runTurn: async ({ sessionId, turnId }) => {
        startedNewTurns.push({ sessionId, turnId });
        return { text: 'new done' };
      },
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
  });

  const deliverHostGroup = (frame) => {
    if (frame && frame.type === 'sendToGroup' && frame.group === 'host:handoff-host' && frame.data) {
      hostBus.push(frame.data);
      oldBridge.handleEnvelope(frame.data).catch(() => {});
      newBridge.handleEnvelope(frame.data).catch(() => {});
    }
    return true;
  };
  oldBridge._sendWs = deliverHostGroup;
  newBridge._sendWs = deliverHostGroup;

  try {
    const fastRun = oldBridge._runTurn({
      sessionId: 'sess_fast', turnId: 't_old_fast',
      payload: { prompt: 'fast', workspacePath: dir, member: { role: 'owner' } },
    });
    const slowRun = oldBridge._runTurn({
      sessionId: 'sess_slow', turnId: 't_old_slow',
      payload: { prompt: 'slow', workspacePath: dir, member: { role: 'owner' } },
    });
    await waitFor(() => releaseFast && releaseSlow, 'both old turns must start before draining');
    oldBridge.startDraining();

    // Queue a new turn on sess_fast on the new bridge while old bridge is draining
    await newBridge.handleEnvelope({
      v: '1.0', type: 'turn.start', sessionId: 'sess_fast', turnId: 't_new_fast',
      payload: { prompt: 'follow up', workspacePath: dir, member: { role: 'owner' } },
    });
    assert.equal(startedNewTurns.length, 0, 'sess_fast must wait while old bridge is still running it');

    // Old bridge finishes sess_fast while sess_slow keeps running
    releaseFast();
    await fastRun;
    await waitFor(() => startedNewTurns.length > 0, 'peer release must start the queued turn');

    assert.equal(newBridge.externalDrainingSessions.has('sess_fast'), false, 'sess_fast must be released immediately via peer handoff');
    assert.equal(newBridge.externalDrainingSessions.has('sess_slow'), true, 'sess_slow must remain draining');
    assert.equal(startedNewTurns.length, 1, 'queued turn on sess_fast must start immediately after peer release');
    assert.equal(startedNewTurns[0].turnId, 't_new_fast');

    // Simulate an old union-only supervisor.mjs re-sending ['sess_fast', 'sess_slow']
    newBridge.setExternalDrainingSessions(['sess_fast', 'sess_slow']);
    assert.equal(newBridge.externalDrainingSessions.has('sess_fast'), false, 'stale union supervisor IPC must not re-lock released sess_fast');
    assert.equal(newBridge.externalDrainingSessions.has('sess_slow'), true);

    // Simulate a late-connecting bridge probing for already-released sess_fast
    const lateBridge = createCopilotHubBridge({
      COPILOT_HUB_URL: 'https://example.test',
      COPILOT_HUB_HOST_ID: 'handoff-host',
      COPILOT_HUB_HOST_TOKEN: 'test',
      COPILOT_HUB_WORKSPACES_ROOT: dir,
    }, {
      externalDrainingSessions: new Set(['sess_fast', 'sess_slow']),
      getWorkspaceTree: async () => [],
      runner: { runTurn: async () => ({ text: 'ok' }) },
      fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    });
    lateBridge._sendWs = (frame) => {
      if (frame && frame.type === 'sendToGroup' && frame.group === 'host:handoff-host' && frame.data) {
        oldBridge.handleEnvelope(frame.data).catch(() => {});
        lateBridge.handleEnvelope(frame.data).catch(() => {});
      }
      return true;
    };
    const prevSend = oldBridge._sendWs;
    oldBridge._sendWs = (frame) => {
      prevSend(frame);
      if (frame && frame.type === 'sendToGroup' && frame.group === 'host:handoff-host' && frame.data) {
        lateBridge.handleEnvelope(frame.data).catch(() => {});
      }
      return true;
    };
    lateBridge._probeExternalDrainingSessions({ force: true });
    await waitFor(() => !lateBridge.externalDrainingSessions.has('sess_fast'), 'probe must recover missed release');
    assert.equal(lateBridge.externalDrainingSessions.has('sess_fast'), false, 'probe must recover missed release for sess_fast');
    assert.equal(lateBridge.externalDrainingSessions.has('sess_slow'), true, 'probe must not release active sess_slow');

    // Duplicate host.drain.released must NOT double-drain >=2 queued turns concurrently
    let inFlight = 0;
    let maxInFlight = 0;
    const dupOrder = [];
    const dupBridge = createCopilotHubBridge({
      COPILOT_HUB_URL: 'https://example.test',
      COPILOT_HUB_HOST_ID: 'handoff-host',
      COPILOT_HUB_HOST_TOKEN: 'test',
      COPILOT_HUB_WORKSPACES_ROOT: dir,
    }, {
      externalDrainingSessions: new Set(['sess_dup']),
      getWorkspaceTree: async () => [],
      runner: {
        runTurn: async ({ turnId }) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          dupOrder.push(turnId);
          await new Promise((r) => setTimeout(r, 30));
          inFlight -= 1;
          return { text: 'dup done' };
        },
      },
      fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    });
    dupBridge._sendWs = () => true;
    await dupBridge.handleEnvelope({
      v: '1.0', type: 'turn.start', sessionId: 'sess_dup', turnId: 't_dup_1',
      payload: { prompt: '1', workspacePath: dir, member: { role: 'owner' } },
    });
    await dupBridge.handleEnvelope({
      v: '1.0', type: 'turn.start', sessionId: 'sess_dup', turnId: 't_dup_2',
      payload: { prompt: '2', workspacePath: dir, member: { role: 'owner' } },
    });
    const relEnv = {
      v: '1.0', type: 'host.drain.released', hostId: 'handoff-host', sessionId: 'sess_dup',
      payload: { bridgeId: 'other-bridge' },
    };
    await dupBridge.handleEnvelope(relEnv);
    await dupBridge.handleEnvelope(relEnv);
    await waitFor(() => dupOrder.length === 2, 'both queued turns must eventually start');
    assert.equal(maxInFlight, 1, 'duplicate host.drain.released must never run two queued turns concurrently');
    assert.deepEqual(dupOrder, ['t_dup_1', 't_dup_2']);

    releaseSlow();
    await slowRun;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('double-drain handoff: older draining worker must not release a session actively locked by a sibling draining worker', async () => {
  const waitFor = async (ready, message) => {
    const deadline = performance.now() + 5000;
    while (!ready() && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(ready(), message);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-double-drain-'));
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-double-drain-locks-'));
  const hostFrames = [];
  let releaseWorker1Slow;
  let releaseWorker2Handoff;
  let worker1SlowStarted = false;
  let worker2HandoffStarted = false;

  const makeBridge = (extra = {}) => createCopilotHubBridge({
    COPILOT_HUB_URL: 'https://example.test',
    COPILOT_HUB_HOST_ID: 'double-drain-host',
    COPILOT_HUB_HOST_TOKEN: 'test',
    COPILOT_HUB_WORKSPACES_ROOT: dir,
    COPILOT_WORKER_SESSION_LOCK_DIR: lockDir,
  }, {
    getWorkspaceTree: async () => [],
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    ...extra,
  });

  const worker1 = makeBridge({
    runner: {
      runTurn: async ({ sessionId }) => {
        if (sessionId === 'sess_slow') {
          worker1SlowStarted = true;
          await new Promise((r) => { releaseWorker1Slow = r; });
        }
        return { text: 'w1 done' };
      },
    },
  });
  const worker2 = makeBridge({
    runner: {
      runTurn: async () => {
        worker2HandoffStarted = true;
        await new Promise((r) => { releaseWorker2Handoff = r; });
        return { text: 'w2 done' };
      },
    },
  });
  const worker3 = makeBridge({
    externalDrainingSessions: new Set(['sess_slow', 'sess_handoff']),
    runner: { runTurn: async () => ({ text: 'w3 done' }) },
  });

  const bus = (frame) => {
    if (frame && frame.type === 'sendToGroup' && frame.group === 'host:double-drain-host' && frame.data) {
      hostFrames.push(frame.data);
      for (const b of [worker1, worker2, worker3]) b.handleEnvelope(frame.data).catch(() => {});
    }
    return true;
  };
  worker1._sendWs = bus;
  worker2._sendWs = bus;
  worker3._sendWs = bus;

  try {
    // Worker #1 runs sess_handoff (completes) and sess_slow (stays active), then enters drain.
    await worker1._runTurn({
      sessionId: 'sess_handoff', turnId: 't_w1_done',
      payload: { prompt: 'first', workspacePath: dir, member: { role: 'owner' } },
    });
    const w1Slow = worker1._runTurn({
      sessionId: 'sess_slow', turnId: 't_w1_slow',
      payload: { prompt: 'slow', workspacePath: dir, member: { role: 'owner' } },
    });
    await waitFor(() => worker1SlowStarted, 'worker1 slow turn started');
    worker1.startDraining();
    assert.equal(worker1._drainingReleasedSessions.has('sess_handoff'), true);

    // Worker #2 takes over sess_handoff and ALSO enters drain while Worker #3 spawns.
    const w2Handoff = worker2._runTurn({
      sessionId: 'sess_handoff', turnId: 't_w2_active',
      payload: { prompt: 'second', workspacePath: dir, member: { role: 'owner' } },
    });
    await waitFor(() => worker2HandoffStarted, 'worker2 handoff turn started');
    worker2.startDraining();

    // Worker #3 probes draining workers: Worker #1 must NOT emit host.drain.released for sess_handoff while Worker #2 holds the lock.
    worker3._probeExternalDrainingSessions({ force: true });
    await new Promise((r) => setTimeout(r, 40));
    const falseReleases = hostFrames.filter((f) => f.type === 'host.drain.released' && f.sessionId === 'sess_handoff');
    assert.equal(falseReleases.length, 0, 'older draining worker must not release a session locked by sibling draining worker');

    // A steer turn arriving while Worker #2 holds sess_handoff must NOT make Worker #1 emit steer_declined or host.drain.released.
    await worker1.handleEnvelope({
      v: '1.0', type: 'turn.start', hostId: 'double-drain-host', sessionId: 'sess_handoff', turnId: 't_steer_handoff',
      payload: { prompt: 'steer', deliveryMode: 'steer', workspacePath: dir, member: { role: 'owner' } },
    });
    assert.equal(
      hostFrames.filter((f) => (f.type === 'host.drain.steer_declined' || f.type === 'host.drain.released') && f.sessionId === 'sess_handoff').length,
      0,
      'older draining worker must stay silent on steer while sibling draining worker owns the lock',
    );

    // Even if a legacy older worker DOES emit host.drain.released for sess_handoff, Worker #3 must NOT poison _releasedExternalDrainingSessions.
    await worker3.handleEnvelope({
      v: '1.0', type: 'host.drain.released', hostId: 'double-drain-host', sessionId: 'sess_handoff',
      payload: { bridgeId: worker1._bridgeInstanceId },
    });
    assert.equal(worker3.externalDrainingSessions.has('sess_handoff'), true);
    assert.equal(worker3._releasedExternalDrainingSessions.has('sess_handoff'), false, 'must not poison _releasedExternalDrainingSessions while externally locked');

    // Subsequent supervisor IPC updating draining sessions (after Worker #1 exits) must keep sess_handoff draining.
    worker3.setExternalDrainingSessions(['sess_handoff']);
    assert.equal(worker3.externalDrainingSessions.has('sess_handoff'), true);

    releaseWorker1Slow();
    releaseWorker2Handoff();
    await Promise.all([w1Slow, w2Handoff]);
    await waitFor(() => !worker3.externalDrainingSessions.has('sess_handoff'), 'sess_handoff releases once worker2 finishes');
  } finally {
    worker1.stop();
    worker2.stop();
    worker3.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test('supervisor retries timed-out IPC and removes per-attempt listeners', async () => {
  const child = createFakeWorkerChild();
  let attempts = 0;
  child.send = (msg) => {
    if (msg.type !== 'status') return;
    attempts++;
    if (attempts === 3) setImmediate(() => child.emit('message', { type: 'status', activeTurns: 1, queuedTurns: 0 }));
  };
  const supervisor = new CopilotWorkerSupervisor({ ipcTimeoutMs: 10, ipcAttempts: 3, ipcRetryDelaysMs: [1, 2] });
  assert.equal((await supervisor.queryWorkerStatus(child)).activeTurns, 1);
  assert.equal(attempts, 3);
  assert.equal(child.listenerCount('message'), 0);
  child.send = (_msg, callback) => callback(new Error('IPC closed'));
  assert.equal(await supervisor.queryWorkerStatus(child), null);
  assert.equal(child.listenerCount('message'), 0);
});

test('supervisor only falls back to fresh current-child snapshots for connected by-turn draining', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-status-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { manifest, bundleBuf } = workerDrainRelease();
  for (const scenario of ['fresh', 'idle', 'stale', 'missing', 'foreign', 'disconnected', 'disabled', 'expires-during-download']) {
    await t.test(scenario, async () => {
      const spawned = [];
      const logs = [];
      let queries = 0;
      const supervisor = new CopilotWorkerSupervisor({
        runtimeDir: path.join(root, scenario),
        updateMode: 'http',
        manifestUrl: 'https://example.test/manifest.json',
        autoUpdate: false,
        byTurnDrain: scenario !== 'disabled',
        ipcTimeoutMs: 5,
        ipcAttempts: 3,
        ipcRetryDelaysMs: [0, 0],
        logger: { info() {}, warn(msg) { logs.push(msg); }, error() {} },
        fetchImpl: async (url) => {
          if (String(url).includes('manifest.json')) {
            return { ok: true, json: async () => nextWorkerManifest(manifest) };
          }
          if (scenario === 'expires-during-download') supervisor.activeSessionsSnapshot.status.at = Date.now() - 60000;
          return { ok: true, arrayBuffer: async () => bundleBuf };
        },
        spawnImpl: (_cmd, _args, opts) => {
          const child = createFakeWorkerChild();
          child.spawnEnv = opts.env;
          const send = child.send;
          child.send = (msg) => {
            if (msg.type === 'status') { queries++; return; }
            send(msg);
          };
          spawned.push(child);
          return child;
        },
      });
      supervisor.start();
      const child = supervisor.child;
      const snapshot = {
        type: 'active-sessions', activeTurns: scenario === 'idle' ? 0 : 1, queuedTurns: scenario === 'idle' ? 0 : 1,
        sessionIds: scenario === 'idle' ? [] : ['active-session', 'queued-session'],
        turns: scenario === 'idle' ? [] : [{ turnId: 'active-turn', sessionId: 'active-session' }],
        at: Date.now() - (scenario === 'stale' ? 60000 : 0),
      };
      if (scenario !== 'missing') child.emit('message', snapshot);
      if (scenario === 'foreign') supervisor.activeSessionsSnapshot.child = new EventEmitter();
      if (scenario === 'disconnected') child.connected = false;
      try {
        const result = await supervisor.checkForUpdate({ force: true });
        if (['fresh', 'idle'].includes(scenario)) {
          assert.equal(result.status, 'updated', result.reason);
          assert.equal(result.drained, true);
          assert.equal(spawned.length, 2);
          assert.equal(spawned[1].spawnEnv.COPILOT_WORKER_DRAINING_SESSIONS, scenario === 'idle' ? undefined : 'active-session,queued-session');
          assert.ok(logs.some((msg) => msg.includes('using fresh current-worker')));
          child.emit('message', { ...snapshot, sessionIds: [...snapshot.sessionIds, 'late-session'], at: Date.now() });
          assert.ok(supervisor.drainingChildren.get(child).sessionIds.includes('late-session'));
          assert.equal(supervisor.activeSessionsSnapshot, null, 'old worker must not seed new worker cache');
        } else {
          assert.equal(result.status, 'deferred');
          assert.equal(result.reason, 'status-unavailable');
          assert.equal(spawned.length, 1);
          assert.equal(fs.existsSync(path.join(root, scenario, 'current.json')), false);
        }
        assert.equal(queries, scenario === 'disconnected' ? 0 : 3);
        assert.equal(child.listenerCount('message'), 1, 'only the persistent supervisor listener remains');
      } finally {
        // Restore the fake IPC connection so stop can finish through its normal path.
        child.connected = true;
        await supervisor.stop();
      }
    });
  }
});

test('Super Master v1 (Copilot): registers get_global_directory, ask_agents + Phase 1 tools in SDK sessionOpts.tools and enforces readonly on super_master.ask', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cp-sm-'));
  try {
    const apiCalls = [];
    let capturedSessionOpts = null;
    let capturedSendPrompt = '';

    const fakeSdkModule = {
      CopilotClient: class FakeCopilotClient {
        async start() {}
        async stop() {}
        async createSession(opts) {
          capturedSessionOpts = opts;
          return {
            sessionId: 'cp-sm-sess-1',
            on() { return () => {}; },
            async sendAndWait(req) {
              capturedSendPrompt = String((req && req.prompt) || '');
              const dirTool = (opts.tools || []).find((t) => t.name === 'get_global_directory');
              if (dirTool && !opts.tools?.some((tool) => tool.name === 'triage_reassign') && req.prompt !== 'Family Chief') {
                const askTool = (opts.tools || []).find((t) => t.name === 'ask_agents');
                const authTool = (opts.tools || []).find((t) => t.name === 'get_github_auth_status');
                const watchTool = (opts.tools || []).find((t) => t.name === 'manage_watch_batch');
                const listProjectsTool = opts.tools.find((t) => t.name === 'list_projects');
                const createProjectTool = opts.tools.find((t) => t.name === 'create_project');
                const decisionTool = opts.tools.find((t) => t.name === 'request_human_decision');
                assert.ok(dirTool && dirTool.skipPermission === true);
                assert.ok(askTool && askTool.skipPermission === true);
                assert.ok(watchTool && watchTool.skipPermission === true);
                assert.ok(authTool && authTool.skipPermission === true);
                assert.ok(listProjectsTool?.skipPermission && createProjectTool?.skipPermission);
                assert.ok(decisionTool && decisionTool.skipPermission === true, 'Chief must mount request_human_decision');
                await dirTool.handler({});
                await authTool.handler({ hostId: 'dsh-a' });
                for (const [tool, toolArgs] of [
                  [listProjectsTool, { repo: 'example/infra' }],
                  [createProjectTool, { name: 'Infra', primaryRepo: 'example/infra' }],
                  [decisionTool, {
                    title: '网易云凭据存放确认',
                    summary: '确认是否在 dell-7400 本机 0600 存放凭据。',
                    category: 'design_choice',
                    options: [
                      { id: 'local_0600', label: '按推荐方案推进', style: 'primary' },
                      { id: 'defer', label: '暂缓', style: 'secondary' },
                    ],
                  }],
                ]) {
                  assert.equal(await opts.hooks.onPreToolUse({ toolName: tool.name, toolArgs }), undefined);
                  assert.equal((await opts.onPermissionRequest({ kind: 'custom-tool', toolName: tool.name })).kind, 'approve-once');
                  await tool.handler(toolArgs);
                }
                await askTool.handler({ targets: ['dsh-a'], question: '查 Agent Hub PR 状态' });
                await watchTool.handler({ action: 'list' });
              }
              return { data: { content: 'Copilot Super Master 汇总完成。' } };
            },
            async destroy() {},
          };
        }
      },
    };

    const runner = createCopilotRunner({
      backend: 'sdk',
      ownerOnly: false,
      sdkLoader: async () => fakeSdkModule,
      logger: { info() {}, warn() {}, error() {} },
    });

    const bridge = createCopilotHubBridge(
      {
        COPILOT_HUB_URL: 'https://hub.example.test',
        COPILOT_HUB_HOST_ID: 'copilot-sm',
        COPILOT_HUB_HOST_TOKEN: 'tok-cp-sm',
        COPILOT_HUB_WORKSPACES_ROOT: wsDir,
      },
      {
        workspacesMap: { owner: wsDir },
        runner,
        fetchImpl: async (url, init) => {
          const body = init && init.body ? JSON.parse(init.body) : null;
          apiCalls.push({ url, method: (init && init.method) || 'GET', body });
          if (String(url).endsWith('/api/decisions')) {
            return { ok: true, status: 201, json: async () => ({ ok: true, decision: { decisionId: 'dec_cp_sm_1', status: 'pending', title: body?.title || '' } }) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      },
    );
    bridge.publishToSession = () => {};

    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      hostId: 'copilot-sm',
      sessionId: 's_cp_super_master_1',
      turnId: 't_cp_sm_1',
      payload: {
        prompt: '现在 Agent Hub 的整体开发进度？',
        isSuperMaster: true,
        turnProfile: 'super_master_interactive',
        executionMode: 'readonly',
        localEditPolicy: 'orchestrate_only',
        sourceMessageId: 'msg_cp_sm_human_1',
        superMasterSystemPrompt: '你是 Super Master。',
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    }, { fromHub: true });

    assert.ok(capturedSessionOpts && Array.isArray(capturedSessionOpts.tools));
    assert.equal(capturedSessionOpts.systemMessage.mode, 'append');
    assert.match(capturedSessionOpts.systemMessage.content, /^你是 Super Master。/);
    assert.equal(capturedSendPrompt, '现在 Agent Hub 的整体开发进度？');
    assert.equal(
      stripSystemInjections('[Super Master 总助手行为约束]\n1. 约束A\n\n[人类当前提问]\n你能干什么？'),
      '你能干什么？',
    );
    assert.deepEqual(
      capturedSessionOpts.tools.map((t) => t.name).sort(),
      [
        'append_task',
        'ask_agents',
        'cloud_cost_get', 'create_project',
        'device_show_image',
        'dispatch_task',
        'get_github_auth_status',
        'get_global_directory',
        'get_host_telemetry',
        'get_task_status',
        'list_projects',
        'list_repo_pull_requests',
        'manage_task_followup',
        'manage_watch_batch',
        'music_control',
        'read_a2a_payload',
        'read_session_reference',
        'read_tool_output_slice',
        'request_human_decision',
        'smart_home_control',
        'smart_home_list',
        'stop_task',
        'tv_capture_screen',
        'tv_play_video',
        'tv_remote_control',
        'verify_task',
        'weather_get',
      ],
    );
    const chiefDecisionCall = apiCalls.find((c) => String(c.url).endsWith('/api/decisions'));
    assert.ok(chiefDecisionCall, 'Chief request_human_decision must POST /api/decisions');
    assert.equal(chiefDecisionCall.method, 'POST');
    assert.equal(chiefDecisionCall.body.sessionId, 's_cp_super_master_1');
    assert.equal(chiefDecisionCall.body.sourceTurnId, 't_cp_sm_1');
    assert.equal(chiefDecisionCall.body.category, 'design_choice');
    assert.ok(apiCalls.some((c) => c.url.includes('/api/super-master/directory')));
    const authCall = apiCalls.find((c) => c.url.includes('/api/super-master/github-auth?'));
    assert.equal(authCall.method, 'GET');
    assert.deepEqual(Object.fromEntries(new URL(authCall.url).searchParams), {
      superMasterSessionId: 's_cp_super_master_1', sourceMessageId: 'msg_cp_sm_human_1', hostId: 'dsh-a', includeEvents: 'true',
    });
    const projectCalls = apiCalls.filter((call) => new URL(call.url).pathname === '/api/super-master/projects');
    assert.deepEqual(projectCalls.map(({ url, method, body }) => [method, Object.fromEntries(new URL(url).searchParams), body]), [
      ['GET', { superMasterSessionId: 's_cp_super_master_1', sourceMessageId: 'msg_cp_sm_human_1', repo: 'example/infra' }, null],
      ['POST', { superMasterSessionId: 's_cp_super_master_1', sourceMessageId: 'msg_cp_sm_human_1' }, { name: 'Infra', primaryRepo: 'example/infra' }],
    ]);
    assert.ok(apiCalls.some((c) => c.url.endsWith('/api/sessions/s_cp_super_master_1/watch-batches?sourceMessageId=msg_cp_sm_human_1')));
    await bridge.handleEnvelope({
      v: '1.0', type: 'turn.start', sessionId: 'sm_triage_copilot', turnId: 't_sm_triage_copilot',
      payload: {
        prompt: 'Triage order', isSuperMaster: true, sessionRole: 'super_master_lead_triage',
        executionMode: 'readonly', localEditPolicy: 'orchestrate_only', sourceMessageId: 'packet_triage',
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    });
    assert.deepEqual(capturedSessionOpts.tools.map(({ name }) => name).sort(),
      ['append_task', 'get_global_directory', 'get_task_status', 'read_tool_output_slice', 'triage_reassign', 'triage_report_unresolved']);
    for (const [index, fields] of [
      { prompt: 'Normal chat' },
      { prompt: 'Project Lead', sessionRole: 'project_coordinator' },
      { prompt: 'Family Chief', isSuperMaster: true, member: { memberId: 'family', role: 'family', workspaceKey: 'owner' } },
    ].entries()) {
      capturedSessionOpts = null;
      await bridge.handleEnvelope({
        v: '1.0', type: 'turn.start', sessionId: `scoped_${index}`, turnId: `scoped_turn_${index}`,
        payload: {
          executionMode: 'readonly', sourceMessageId: `msg_scoped_${index}`,
          member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' }, ...fields,
        },
      });
      assert.ok(capturedSessionOpts, fields.prompt);
      assert.ok(!capturedSessionOpts.tools?.some(({ name }) => ['list_projects', 'create_project'].includes(name)), fields.prompt);
    }
    const askCall = apiCalls.find((c) => c.url.endsWith('/api/super-master/ask-bounded'));
    assert.ok(askCall, 'Copilot ask_agents must call POST /api/super-master/ask-bounded');
    assert.equal(askCall.body.superMasterSessionId, 's_cp_super_master_1');
    assert.equal(askCall.body.sourceMessageId, 'msg_cp_sm_human_1');
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('createCopilotHubBridge (Copilot): recovers missed turn.start via heartbeat pendingTurnCount and deduplicates repeat WS delivery', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cp-reliable-turn-'));
  try {
    const ackedTurnIds = [];
    const executedPrompts = [];
    const missedEnv = {
      v: '1.0',
      type: 'turn.start',
      sessionId: 's_0123456789abcdef',
      turnId: 't_cp_missed_1',
      hostId: 'example-copilot',
      payload: {
        prompt: '继续处理示例任务',
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
      },
    };
    let pendingList = [{ turnId: missedEnv.turnId, sessionId: missedEnv.sessionId, envelope: missedEnv }];

    const bridge = createCopilotHubBridge(
      {
        COPILOT_HUB_URL: 'https://hub.example.test',
        COPILOT_HUB_HOST_ID: 'example-copilot',
        COPILOT_HUB_HOST_TOKEN: 'tok-cp-reliable',
        COPILOT_HUB_WORKSPACES_ROOT: wsDir,
      },
      {
        workspacesMap: { owner: wsDir },
        getWorkspaceTree: () => [],
        getMcpServers: async () => [],
        fetchImpl: async (url) => {
          if (url.endsWith('/api/hosts/heartbeat')) {
            return { ok: true, status: 200, json: async () => ({ ok: true, pendingTurnCount: pendingList.length }) };
          }
          if (url.endsWith('/api/hosts/pending-turns')) {
            return { ok: true, status: 200, json: async () => ({ ok: true, pendingTurns: [...pendingList] }) };
          }
          if (url.includes('/api/hosts/pending-turns/') && url.endsWith('/ack')) {
            const tid = decodeURIComponent(url.split('/pending-turns/')[1].replace('/ack', ''));
            ackedTurnIds.push(tid);
            pendingList = pendingList.filter((p) => p.turnId !== tid);
            return { ok: true, status: 200, json: async () => ({ ok: true, acked: true }) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{}' };
        },
        runner: {
          async runTurn(opts) {
            executedPrompts.push(opts.prompt);
            return { text: '已恢复执行。' };
          },
        },
      },
    );
    bridge.publishToSession = () => {};

    await bridge.sendHeartbeat();
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(executedPrompts, ['继续处理示例任务']);
    assert.deepEqual(ackedTurnIds, ['t_cp_missed_1']);

    // Duplicate delivery is ignored
    await bridge.handleEnvelope(missedEnv);
    assert.deepEqual(executedPrompts, ['继续处理示例任务']);
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('runner (SDK): Super Master localEditPolicy hard gate & reasoningEffort passthrough with fallback', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cp-sm-gate-'));
  try {
    const capturedSessionOpts = [];
    const permissionResults = {};
    let attempt = 0;

    class FakeReasoningAndGateClient {
      async start() {}
      async stop() {}
      async createSession(opts) {
        attempt += 1;
        capturedSessionOpts.push({ ...opts });
        if (attempt === 1 && opts.reasoningEffort === 'xhigh') {
          throw new Error('Model does not support reasoningEffort parameter');
        }
        return {
          sessionId: `sdk-sm-${attempt}`,
          on(cb) { this._cb = cb; return () => {}; },
          async sendAndWait() {
            permissionResults.edit = await opts.onPermissionRequest({ kind: 'write', toolName: 'edit' });
            permissionResults.create = await opts.onPermissionRequest({ kind: 'write', toolName: 'create' });
            permissionResults.powershell = await opts.onPermissionRequest({ kind: 'shell', toolName: 'powershell' });
            permissionResults.shell = await opts.onPermissionRequest({ kind: 'shell' });
            permissionResults.view = await opts.onPermissionRequest({ kind: 'read', toolName: 'view' });
            permissionResults.grep = await opts.onPermissionRequest({ kind: 'read', toolName: 'grep' });
            permissionResults.dispatch = await opts.onPermissionRequest({ kind: 'mcp', toolName: 'dispatch_task' });
            permissionResults.directory = await opts.onPermissionRequest({ kind: 'mcp', toolName: 'get_global_directory' });
            permissionResults.verify = await opts.onPermissionRequest({ kind: 'mcp', toolName: 'verify_task' });
            this._cb({ type: 'assistant.message', data: { messageId: 'm-sm-1', content: '编排完成' } });
            this._cb({ type: 'session.idle', data: {} });
          },
          async destroy() {},
        };
      }
    }

    const runner = createCopilotRunner({
      engine: 'sdk',
      ownerOnly: true,
      sdkLoader: async () => ({ CopilotClient: FakeReasoningAndGateClient }),
    });

    const res = await runner.runTurn({
      sessionId: 'hub-sm-gate-1',
      prompt: '核查并派单',
      workspaceDir: wsDir,
      member: { memberId: 'owner', role: 'owner' },
      executionMode: 'autopilot',
      localEditPolicy: 'orchestrate_only',
      reasoningEffort: 'xhigh',
      onDelta: () => {},
      onTool: () => {},
    });

    assert.equal(res.text, '编排完成');
    assert.equal(capturedSessionOpts.length, 2, 'should retry createSession without reasoningEffort on unsupported error');
    assert.equal(capturedSessionOpts[0].reasoningEffort, 'xhigh');
    assert.equal(capturedSessionOpts[1].reasoningEffort, undefined);

    for (const key of ['edit', 'create', 'powershell', 'shell']) {
      assert.equal(permissionResults[key].kind, 'denied-by-permission-request-hook');
      assert.equal(permissionResults[key].interrupt, false);
      assert.match(permissionResults[key].message, /Read-only/);
    }
    assert.equal(permissionResults.view.kind, 'approve-once');
    assert.equal(permissionResults.grep.kind, 'approve-once');
    assert.equal(permissionResults.dispatch.kind, 'approve-once');
    assert.equal(permissionResults.directory.kind, 'approve-once');
    assert.equal(permissionResults.verify.kind, 'approve-once');
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

for (const mode of [
  { executionMode: 'readonly' },
  { executionMode: 'autopilot', localEditPolicy: 'orchestrate_only' },
  { executionMode: 'autopilot', localEditPolicy: 'readonly' },
]) {
  for (const resume of [false, true]) {
    test(`runner (SDK): restricted tool visibility and noninterrupting denial (${JSON.stringify(mode)}, resume=${resume})`, async () => {
      let captured;
      const readRequests = [
        { kind: 'read', path: 'README.md' },
        { kind: 'url', url: 'https://example.com' },
        { kind: 'url', toolName: 'web_fetch' },
        { kind: 'read', toolName: 'glob' },
        { kind: 'read', toolName: 'grep' },
        { kind: 'mcp', serverName: 'github-mcp-server', toolName: 'get_file_contents', readOnly: true },
        { kind: 'mcp', toolName: 'github-mcp-server-search_code' },
        { kind: 'mcp', toolName: 'get_global_directory' },
        { kind: 'mcp', toolName: 'dispatch_task' },
      ];
      const deniedRequests = [
        { kind: 'write', toolName: 'view' },
        { kind: 'shell', toolName: 'grep' },
        { kind: 'url', toolName: 'powershell' },
        { kind: 'mcp', toolName: 'github-mcp-server-create_issue', readOnly: true },
        { kind: 'mcp', toolName: 'github-mcp-server-get_file_contents', readOnly: false },
        { kind: 'mcp', toolName: 'unknown_tool' },
        { kind: 'custom-tool', toolName: 'run_code' },
        { kind: 'url', managedApprovalRequired: true },
        { kind: 'read', requestSandboxBypass: true },
      ];
      class Client {
        async start() {}
        async stop() {}
        async createSession(opts) { assert.equal(resume, false); return this.open(opts); }
        async resumeSession(sid, opts) { assert.equal(sid, 'existing-restricted'); return this.open(opts); }
        open(opts) {
          captured = opts;
          return {
            sessionId: 'existing-restricted',
            on(cb) { this.cb = cb; return () => {}; },
            async sendAndWait() {
              for (const req of deniedRequests) {
                const result = await opts.onPermissionRequest(req);
                assert.equal(result.kind, 'denied-by-permission-request-hook');
                assert.equal(result.interrupt, false);
                assert.match(result.message, /Continue/);
                assert.deepEqual(Object.keys(result).sort(), ['interrupt', 'kind', 'message']);
              }
              for (const req of readRequests) {
                assert.deepEqual(await opts.onPermissionRequest(req), { kind: 'approve-once' });
              }
              assert.equal(opts.hooks.onPreToolUse({ toolName: 'powershell' }).permissionDecision, 'ask');
              assert.equal(opts.hooks.onPreToolUse({ toolName: 'view' }), undefined);
              this.cb({ type: 'assistant.message', data: { content: 'Finished using read-only tools after denial.' } });
            },
          };
        }
      }
      const runner = createCopilotRunner({
        engine: 'sdk',
        sessionMapPath: '',
        sdkLoader: async () => ({ CopilotClient: Client }),
        idleTimeoutMs: 0,
      });
      const result = await runner.runTurn({
        ...mode,
        sessionId: 'restricted-hub',
        ...(resume ? { externalSessionId: 'existing-restricted' } : {}),
        member: { role: 'owner' },
        workspaceDir: os.tmpdir(),
        prompt: 'Research only',
        systemPrompt: 'Existing system instructions.',
        hubTools: [
          { name: 'dispatch_task', execute: async () => 'dispatched' },
          { name: 'write_file', execute: () => { throw new Error('Must never run'); } },
        ],
        onDelta() {},
        onTool() {},
        onApproval: async () => { throw new Error('Restricted requests must not open an approval prompt'); },
      });
      assert.match(result.text, /Finished using read-only tools after denial/);
      for (const name of ['powershell', 'bash', 'shell', 'edit', 'create', 'write_file', 'delete_file', 'run_code', 'task']) {
        assert.ok(captured.excludedTools.includes(name), name);
      }
      for (const name of ['view', 'glob', 'grep', 'web_fetch', 'dispatch_task', 'ask_agents']) {
        assert.ok(!captured.excludedTools.includes(name), name);
      }
      assert.deepEqual(captured.tools.map((spec) => spec.name), ['dispatch_task']);
      assert.deepEqual(captured.includedBuiltinAgents, []);
      assert.equal(captured.systemMessage.mode, 'append');
      assert.match(captured.systemMessage.content, /Existing system instructions/);
      assert.match(captured.systemMessage.content, /Read-only local tool boundary/);
      assert.equal(captured.hooks.onPreToolUse({ toolName: 'view' }).permissionDecision, 'deny');
    });
  }
}

test('runner: game/no_tools create and resume disable all tools and cannot fall back to ACP', async (t) => {
  const gameRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-game-scope-'));
  t.after(() => fs.rmSync(gameRoot, { recursive: true, force: true }));
  const scopes = [];
  for (const resume of [false, true]) {
    let captured;
    let resumed = false;
    class Client {
      async start() {}
      async stop() {}
      async createSession(opts) { return this.open(opts); }
      async resumeSession(sid, opts) {
        assert.equal(sid, 'game-sdk');
        resumed = true;
        return this.open(opts);
      }
      open(opts) {
        captured = opts;
        return {
          sessionId: 'game-sdk',
          on() { return () => {}; },
          async sendAndWait() {
            const denied = await opts.onPermissionRequest({ kind: 'read', toolName: 'view' });
            assert.equal(denied.kind, 'denied-by-permission-request-hook');
            assert.equal(denied.interrupt, false);
          },
        };
      }
    }
    const runner = createCopilotRunner({
      engine: 'acp',
      sessionStateRoot: path.join(gameRoot, 'session-state'),
      sessionMapPath: '',
      sdkLoader: async () => ({ CopilotClient: Client }),
      spawnImpl() { throw new Error('Restricted ACP must route to SDK'); },
    });
    await runner.runTurn({
      sessionId: 'game',
      ...(resume ? { externalSessionId: 'game-sdk' } : {}),
      executionMode: 'no_tools',
      disableMcp: true,
      member: { role: 'owner' },
      workspaceDir: os.tmpdir(),
      hubTools: [{ name: 'get_global_directory' }],
      onDelta() {},
      onTool() {},
    });
    assert.deepEqual(captured.availableTools, []);
    assert.deepEqual(captured.mcpServers, {});
    assert.equal(captured.enableSessionStore, true);
    assert.equal(resumed, resume);
    scopes.push(captured.configDirectory);
    assert.deepEqual(captured.includedBuiltinAgents, []);
    assert.equal(captured.tools, undefined);
    assert.equal(captured.skillDirectories, undefined);
    assert.equal(captured.systemMessage.mode, 'replace');
    assert.match(captured.systemMessage.content, /No-tools game isolation/);
    assert.equal(captured.hooks.onPreToolUse({ toolName: 'view' }).permissionDecision, 'deny');
  }
  assert.equal(scopes[0], scopes[1]);
  const unavailable = createCopilotRunner({
    engine: 'acp',
    sessionMapPath: '',
    sdkLoader: async () => { throw new Error('Missing SDK'); },
    spawnImpl() { throw new Error('Must not fall back'); },
  });
  await assert.rejects(unavailable.runTurn({
    sessionId: 'restricted-no-sdk',
    executionMode: 'readonly',
    member: { role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta() {},
    onTool() {},
  }), /Restricted tool modes require/);
});

for (const event of [
  { type: 'session.error', data: { message: 'Operation cancelled by user' } },
  { type: 'abort', data: { reason: 'user_abort' } },
  { type: 'session.idle', data: { aborted: true } },
  { type: 'session.autopilot_stopped', data: { reason: 'aborted' } },
  { type: 'session.autopilot_stopped', data: { reason: 'error' } },
  { type: 'session.autopilot_stopped', data: { reason: 'background_timeout' } },
]) {
  test(`runner (SDK): terminal ${event.type} never returns partial output as success`, async () => {
    class Client {
      async start() {}
      async stop() {}
      async createSession() {
        return {
          sessionId: 'aborted-sdk',
          on(cb) { this.cb = cb; return () => {}; },
          async sendAndWait() {
            this.cb({ type: 'assistant.message_delta', data: { deltaContent: 'Partial response' } });
            this.cb(event);
          },
        };
      }
    }
    const runner = createCopilotRunner({ engine: 'sdk', sessionMapPath: '', sdkLoader: async () => ({ CopilotClient: Client }) });
    await assert.rejects(runner.runTurn({
      sessionId: 'aborted',
      member: { role: 'owner' },
      workspaceDir: os.tmpdir(),
      onDelta() {},
      onTool() {},
    }), /cancelled|abort|error|timeout/i);
  });
}

test('copilot-worker watcher suppresses intermediate events.jsonl mirroring while session is externally draining and avoids retroactive dump', async () => {
  const tmpStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-watch-drain-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-watch-ws-'));
  try {
    const copilotSid = 'sess-watch-drain-1';
    const sessDir = path.join(tmpStateRoot, copilotSid);
    fs.mkdirSync(sessDir, { recursive: true });
    const eventsPath = path.join(sessDir, 'events.jsonl');
    fs.writeFileSync(
      eventsPath,
      `${JSON.stringify({ id: 'u1', type: 'user.message', timestamp: new Date().toISOString(), data: { content: 'start' } })}\n`,
      'utf8',
    );

    const published = [];
    const bridge = createCopilotHubBridge(
      {
        COPILOT_HUB_URL: 'https://hub.example',
        COPILOT_HUB_HOST_ID: 'watch-host',
        COPILOT_HUB_HOST_TOKEN: 'tok',
        COPILOT_HUB_WORKSPACES_ROOT: wsDir,
        COPILOT_SESSION_STATE_ROOT: tmpStateRoot,
      },
      {
        externalDrainingSessions: new Set(['s_hub_drain']),
        runner: { runTurn: async () => ({ text: 'ok' }) },
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      },
    );
    bridge.publishToSession = (sessionId, type, turnId, payload) => {
      published.push({ sessionId, type, turnId, payload });
    };

    try {
      bridge.onSessionBound(copilotSid, 's_hub_drain');

      // Append an intermediate assistant.message while externalDrainingSessions owns s_hub_drain
      fs.appendFileSync(
        eventsPath,
        `${JSON.stringify({ id: 'a_mid', type: 'assistant.message', timestamp: new Date().toISOString(), data: { messageId: 'm_mid', content: '中间进度更新' } })}\n`,
        'utf8',
      );
      await new Promise((r) => setTimeout(r, 1750));
      assert.equal(
        published.filter((p) => p.type === 'session.message').length,
        0,
        'watcher must not mirror intermediate assistant.message while externally draining',
      );

      // Clear external draining -> previously seen intermediate message must NOT be retroactively dumped
      bridge.clearExternalDrainingSession('s_hub_drain');
      await new Promise((r) => setTimeout(r, 1750));
      assert.equal(
        published.filter((p) => p.type === 'session.message').length,
        0,
        'cleared draining session must not retroactively emit intermediate messages',
      );

      // A genuinely new message after drain completes IS mirrored normally
      fs.appendFileSync(
        eventsPath,
        `${JSON.stringify({ id: 'a_after', type: 'assistant.message', timestamp: new Date().toISOString(), data: { messageId: 'm_after', content: '空闲后本地新消息' } })}\n`,
        'utf8',
      );
      await new Promise((r) => setTimeout(r, 1750));
      const mirrored = published.filter((p) => p.type === 'session.message');
      assert.equal(mirrored.length, 1);
      assert.equal(mirrored[0].payload.message.content, '空闲后本地新消息');
    } finally {
      bridge.stop();
    }
  } finally {
    fs.rmSync(tmpStateRoot, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('runner (SDK): aligns native autopilot session mode, verifies mode.get() readback, forwards SDK v4 execution.autopilot with fallback, and enforces downgrade fail-closed', async (t) => {
  const modeCalls = [];
  const createdOpts = [];
  let sessionMode = 'interactive';
  let rejectExecutionOnce = true;
  let sendCount = 0;

  class ModeSdkClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async ping() { return { ok: true }; }
    _makeSession(id) {
      let emit = null;
      return {
        sessionId: id,
        rpc: {
          mode: {
            async get() {
              modeCalls.push({ op: 'get', mode: sessionMode });
              return sessionMode;
            },
            async set(req) {
              modeCalls.push({ op: 'set', req });
              sessionMode = req.mode;
              // Mirror real SDK v4 quirk: status:"unchanged" alongside modeApplied:true
              return { status: 'unchanged', modelChanged: false, modeApplied: true };
            },
          },
        },
        on(fn) { emit = fn; return () => { if (emit === fn) emit = null; }; },
        async disconnect() {},
        async sendAndWait() {
          sendCount += 1;
          emit?.({ type: 'assistant.turn_start', data: { agentMode: sessionMode } });
          emit?.({ type: 'assistant.message', data: { messageId: `m-${sendCount}`, content: `mode=${sessionMode}` } });
          emit?.({ type: 'session.idle', data: {} });
        },
      };
    }
    async createSession(opts) {
      createdOpts.push(opts);
      if (rejectExecutionOnce && opts.execution) {
        rejectExecutionOnce = false;
        throw new Error('Unknown option: execution.autopilot is unsupported');
      }
      return this._makeSession('sdk-ap-1');
    }
    async resumeSession(id, opts) {
      createdOpts.push(opts);
      return this._makeSession(id);
    }
  }

  const sdkV4 = {
    CopilotClient: ModeSdkClient,
    RuntimeConnection: { forSpawnedStdio() {} },
  };
  const runner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'copilot',
    sessionMapPath: '',
    autopilotMaxContinues: 7,
    sdkLoader: async () => sdkV4,
    logger: { warn() {}, info() {}, error() {} },
  });
  t.after(() => runner.stop());

  // 1. Unrestricted Hub autopilot enables native autopilot (and retries cleanly if execution option is rejected)
  const r1 = await runner.runTurn({
    sessionId: 'hub-ap-1',
    prompt: 'ship feature',
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(r1.text, 'mode=autopilot');
  assert.deepEqual(createdOpts[0].execution, { autopilot: { continuationEnabled: true, maxContinues: 7 } });
  assert.equal(createdOpts[1].execution, undefined);
  assert.equal(r1.telemetry.requestedAgentMode, 'autopilot');
  assert.equal(r1.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(r1.telemetry.agentModeFallback, undefined);
  assert.ok(modeCalls.some((c) => c.op === 'set' && c.req.mode === 'autopilot' && c.req.expectedMode === 'interactive'));

  // 2. Switching to hitl downgrades autopilot -> interactive
  const r2 = await runner.runTurn({
    sessionId: 'hub-ap-1',
    prompt: 'review gently',
    executionMode: 'hitl',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(r2.text, 'mode=interactive');
  assert.equal(r2.telemetry.requestedAgentMode, 'interactive');
  assert.equal(r2.telemetry.effectiveAgentMode, 'interactive');
  assert.ok(modeCalls.some((c) => c.op === 'set' && c.req.mode === 'interactive' && c.req.expectedMode === 'autopilot'));

  // 3. Restricted localEditPolicy or interactiveWrap never requests native autopilot
  sessionMode = 'interactive';
  modeCalls.length = 0;
  const r3 = await runner.runTurn({
    sessionId: 'hub-ap-restricted',
    prompt: 'orchestrate only',
    executionMode: 'autopilot',
    localEditPolicy: 'orchestrate_only',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(r3.telemetry.requestedAgentMode, 'interactive');
  assert.equal(r3.telemetry.effectiveAgentMode, 'interactive');
  assert.equal(modeCalls.some((c) => c.op === 'set'), false);

  // 4. External Desktop session (externalSessionId) NEVER calls rpc.mode.set
  sessionMode = 'autopilot';
  modeCalls.length = 0;
  const rExt = await runner.runTurn({
    sessionId: 'hub-ext-desktop',
    externalSessionId: 'desktop-native-1',
    prompt: 'continue desktop chat',
    executionMode: 'hitl',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(modeCalls.some((c) => c.op === 'set'), false, 'external Desktop session must never mutate mode');
  assert.equal(rExt.telemetry.requestedAgentMode, undefined);
  assert.equal(rExt.telemetry.effectiveAgentMode, 'autopilot');

  // 5. Fail-closed when downgrade from autopilot -> interactive is refused
  let refusedSendCount = 0;
  class RefusingDowngradeClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async createSession() {
      return {
        sessionId: 'sdk-stuck-ap',
        rpc: {
          mode: {
            async get() { return 'autopilot'; },
            async set() { return { status: 'confirmation_required', confirmation: { prompt: 'confirm?' }, modeApplied: false }; },
          },
        },
        on() { return () => {}; },
        async disconnect() {},
        async sendAndWait() { refusedSendCount += 1; },
      };
    }
  }
  const failClosedRunner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'copilot',
    sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: RefusingDowngradeClient }),
    logger: { warn() {}, info() {}, error() {} },
  });
  t.after(() => failClosedRunner.stop());
  await assert.rejects(
    () => failClosedRunner.runTurn({
      sessionId: 'hub-stuck-ap',
      prompt: 'must not run autonomously',
      executionMode: 'hitl',
      workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
      onDelta() {},
      onTool() {},
    }),
    /refused to switch session mode to interactive/i,
  );
  assert.equal(refusedSendCount, 0, 'sendAndWait must not run when downgrade fails');

  // 5b. SDK v0.2 { mode } object responses, cancelled status without modeApplied, empty readbacks, and get-only unverified mode all fail closed on interactive
  for (const [label, modeRpc] of [
    ['v0.2 { mode } refused downgrade', { get: async () => ({ mode: 'autopilot' }), set: async () => ({ mode: 'autopilot' }) }],
    ['status:cancelled + null readback', (() => { let n = 0; return { get: async () => (n++ === 0 ? 'autopilot' : null), set: async () => ({ status: 'cancelled', modelChanged: false }) }; })()],
    ['get-only unreadable mode', { get: async () => null }],
    ['plan -> interactive confirmation_required', { get: async () => 'plan', set: async () => ({ status: 'confirmation_required', confirmation: { prompt: 'compact?' }, modeApplied: false }) }],
    ['plan -> autopilot expectedMode race', (() => { let n = 0; return { get: async () => (n++ === 0 ? 'plan' : 'autopilot'), set: async () => ({ status: 'unchanged', modeApplied: false }) }; })()],
    ['plan -> interactive RPC failure', { get: async () => 'plan', set: async () => { throw new Error('mode RPC unavailable'); } }],
  ]) {
    let leakedSend = 0;
    class StrictFailClosedClient {
      async start() {}
      async stop() {}
      async forceStop() {}
      async createSession() {
        return {
          sessionId: `sdk-fc-${label}`,
          rpc: { mode: modeRpc },
          on() { return () => {}; },
          async disconnect() {},
          async sendAndWait() { leakedSend += 1; },
        };
      }
    }
    const strictRunner = createCopilotRunner({
      engine: 'sdk',
      copilotBin: 'copilot',
      sessionMapPath: '',
      sdkLoader: async () => ({ CopilotClient: StrictFailClosedClient }),
      logger: { warn() {}, info() {}, error() {} },
    });
    t.after(() => strictRunner.stop());
    await assert.rejects(
      () => strictRunner.runTurn({
        sessionId: `hub-fc-${label}`,
        prompt: 'must stay interactive',
        executionMode: 'hitl',
        workspaceDir: os.tmpdir(),
        member: { memberId: 'owner', role: 'owner' },
        onDelta() {},
        onTool() {},
      }),
      /interactive/i,
      label,
    );
    assert.equal(leakedSend, 0, `${label}: sendAndWait must not run`);
  }

  // 5c. SDK v0.2 { mode } object responses work cleanly for autopilot activation & passive external readback
  let objMode = 'interactive';
  let objSetCount = 0;
  class ObjModeClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async createSession() {
      let emit = null;
      return {
        sessionId: 'sdk-v02-mode',
        rpc: {
          mode: {
            async get() { return { mode: objMode }; },
            async set(req) { objSetCount += 1; objMode = req.mode; return { mode: objMode }; },
          },
        },
        on(fn) { emit = fn; return () => {}; },
        async disconnect() {},
        async sendAndWait() { emit?.({ type: 'assistant.message', data: { content: objMode } }); },
      };
    }
    async resumeSession(id) { return this.createSession(id); }
  }
  const objRunner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'copilot',
    sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: ObjModeClient }),
    logger: { warn() {}, info() {}, error() {} },
  });
  t.after(() => objRunner.stop());
  const rObj = await objRunner.runTurn({
    sessionId: 'hub-obj-ap',
    prompt: 'go',
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(rObj.text, 'autopilot');
  assert.equal(rObj.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(objSetCount, 1);

  // 6. Legacy SDK without rpc.mode degrades autopilot gracefully with agentModeFallback: true
  class LegacyNoModeClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async createSession() {
      let emit = null;
      return {
        sessionId: 'sdk-legacy-1',
        rpc: {},
        on(fn) { emit = fn; return () => {}; },
        async disconnect() {},
        async sendAndWait() {
          emit?.({ type: 'assistant.message', data: { messageId: 'm-leg', content: 'legacy ok' } });
        },
      };
    }
  }
  const legacyRunner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'copilot',
    sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: LegacyNoModeClient }),
    logger: { warn() {}, info() {}, error() {} },
  });
  t.after(() => legacyRunner.stop());
  const rLegacy = await legacyRunner.runTurn({
    sessionId: 'hub-legacy-ap',
    prompt: 'run on old sdk',
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(rLegacy.text, 'legacy ok');
  assert.equal(rLegacy.telemetry.requestedAgentMode, 'autopilot');
  assert.equal(rLegacy.telemetry.effectiveAgentMode, 'interactive');
  assert.equal(rLegacy.telemetry.agentModeFallback, true);
});

test('runner (SDK): native autopilot task_complete summary replaces stale pre-tool progress text and preserves post-tool visible output', async (t) => {
  const scenarios = [
    {
      name: 'pre-tool progress followed by task_complete',
      emitEvents(emit) {
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'assistant.message', data: { messageId: 'm1', content: '正在检查连通性。', toolRequests: [] } });
        emit({ type: 'assistant.message', data: { messageId: 'm2', content: '', toolRequests: [{ name: 'get_ping' }] } });
        emit({ type: 'tool.execution_start', data: { callId: 'c1', toolName: 'get_ping' } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c1', toolName: 'get_ping', success: true } });
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'assistant.message', data: { messageId: 'm3', content: '', toolRequests: [{ name: 'task_complete' }] } });
        emit({ type: 'tool.execution_start', data: { callId: 'c2', toolName: 'task_complete', arguments: { summary: 'pong' } } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c2', toolName: 'task_complete', success: true } });
        emit({ type: 'session.task_complete', data: { summary: 'pong' } });
        emit({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
      },
      expected: 'pong',
    },
    {
      name: 'post-tool visible answer plus distinct task_complete summary',
      emitEvents(emit) {
        emit({ type: 'tool.execution_start', data: { callId: 'c1', toolName: 'get_ping' } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c1', toolName: 'get_ping', success: true } });
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'assistant.message_delta', data: { messageId: 'm2', deltaContent: 'Ping succeeded: pong' } });
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'tool.execution_start', data: { callId: 'c2', toolName: 'task_complete', arguments: { summary: 'Done.' } } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c2', toolName: 'task_complete', success: true } });
        emit({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
      },
      expected: 'Ping succeeded: pong\n\nDone.',
    },
    {
      name: 'failed task_complete does not leak stale summary into later fallback',
      emitEvents(emit) {
        emit({ type: 'tool.execution_start', data: { callId: 'c1', toolName: 'task_complete', arguments: { summary: 'premature' } } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c1', toolName: 'task_complete', success: false } });
        emit({ type: 'session.task_complete', data: { success: false, summary: 'premature' } });
        emit({ type: 'assistant.message_delta', data: { messageId: 'm2', deltaContent: 'Recovered final answer.' } });
      },
      expected: 'Recovered final answer.',
    },
    {
      name: 'reviewer-rejected session.task_complete (outcome:continue) clears premature summary even before max_continues',
      emitEvents(emit) {
        emit({ type: 'tool.execution_start', data: { callId: 'c1', toolName: 'task_complete', arguments: { summary: 'PREMATURE_DONE' } } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c1', toolName: 'task_complete', success: true } });
        emit({ type: 'session.task_complete', data: { success: false, outcome: 'continue', summary: 'PREMATURE_DONE' } });
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'assistant.message_delta', data: { messageId: 'm2', deltaContent: 'Actually blocked on failing test.' } });
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'session.autopilot_stopped', data: { reason: 'max_continues' } });
      },
      expected: 'Actually blocked on failing test.',
    },
    {
      name: 'post-work detailed reply followed by continuation closing phrase and task_complete preserves full reply',
      emitEvents(emit) {
        emit({ type: 'tool.execution_start', data: { callId: 'c1', toolName: 'get_global_directory' } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c1', toolName: 'get_global_directory', success: true } });
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: '详细核查结果：一小时硬超时尚未放开，详见 runner.mjs。' } });
        emit({ type: 'assistant.message', data: { messageId: 'm1', content: '详细核查结果：一小时硬超时尚未放开，详见 runner.mjs。', toolRequests: [] } });
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'assistant.message_delta', data: { messageId: 'm2', deltaContent: '核查已结束。' } });
        emit({ type: 'assistant.message', data: { messageId: 'm2', content: '核查已结束。', toolRequests: [{ name: 'task_complete' }] } });
        emit({ type: 'tool.execution_start', data: { callId: 'c2', toolName: 'task_complete', arguments: { summary: '核查已结束。' } } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c2', toolName: 'task_complete', success: true } });
        emit({ type: 'session.task_complete', data: { summary: '核查已结束。' } });
        emit({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
      },
      expected: '详细核查结果：一小时硬超时尚未放开，详见 runner.mjs。\n\n核查已结束。',
    },
    {
      name: 'failed task_complete after post-work reply preserves full reply across continuation closeout',
      emitEvents(emit) {
        emit({ type: 'tool.execution_start', data: { callId: 'c1', toolName: 'view' } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c1', toolName: 'view', success: true } });
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: '完整根因与修复计划。' } });
        emit({ type: 'assistant.message', data: { messageId: 'm1', content: '完整根因与修复计划。', toolRequests: [{ name: 'task_complete' }] } });
        emit({ type: 'tool.execution_start', data: { callId: 'c2', toolName: 'task_complete', arguments: { summary: '已结束本轮。' } } });
        emit({ type: 'tool.execution_complete', data: { callId: 'c2', toolName: 'task_complete', success: false } });
        emit({ type: 'assistant.turn_start', data: { agentMode: 'autopilot' } });
        emit({ type: 'assistant.message_delta', data: { messageId: 'm2', deltaContent: '已结束本轮。' } });
        emit({ type: 'session.autopilot_stopped', data: { reason: 'max_continues' } });
      },
      expected: '完整根因与修复计划。\n\n已结束本轮。',
    },
  ];

  for (const scenario of scenarios) {
    class TraceClient {
      async start() {}
      async stop() {}
      async forceStop() {}
      async createSession() {
        let emit = null;
        return {
          sessionId: `sdk-tc-${scenario.name}`,
          on(fn) { emit = fn; return () => {}; },
          async disconnect() {},
          async sendAndWait() { scenario.emitEvents(emit); },
        };
      }
    }
    const runner = createCopilotRunner({
      engine: 'sdk',
      copilotBin: 'copilot',
      sessionMapPath: '',
      sdkLoader: async () => ({ CopilotClient: TraceClient }),
      logger: { warn() {}, info() {}, error() {} },
    });
    t.after(() => runner.stop());
    let preview = '';
    const res = await runner.runTurn({
      sessionId: `hub-tc-${scenario.name}`,
      prompt: 'ping',
      executionMode: 'autopilot',
      workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
      onDelta: (chunk) => { preview += chunk; },
      onReset: () => { preview = ''; },
      onTool() {},
    });
    assert.equal(res.text, scenario.expected, scenario.name);
    assert.equal(preview, scenario.expected, `${scenario.name} preview`);
  }
});

test('runner (CLI): passes --autopilot flags only for unrestricted Hub-owned autopilot turns', async () => {
  const captured = [];
  const runner = createCopilotRunner({
    engine: 'cli',
    copilotBin: 'cli-for-test',
    sessionMapPath: '',
    autopilotMaxContinues: 9,
    spawnImpl(_bin, args) {
      captured.push(args);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ type: 'assistant.turn_start', data: { agentMode: args.includes('--autopilot') ? 'autopilot' : 'interactive' } })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'assistant.message', data: { content: 'ok' } })}\n`);
        child.stdout.end();
        child.emit('close', 0);
      });
      return child;
    },
  });

  const rAp = await runner.runTurn({
    sessionId: 'cli-ap-1',
    prompt: 'ship it',
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.ok(captured[0].includes('--autopilot'));
  const idx = captured[0].indexOf('--max-autopilot-continues');
  assert.equal(captured[0][idx + 1], '9');
  assert.ok(captured[0].includes('--allow-all-tools'));
  assert.equal(rAp.telemetry.requestedAgentMode, 'autopilot');
  assert.equal(rAp.telemetry.effectiveAgentMode, 'autopilot');

  const rHitl = await runner.runTurn({
    sessionId: 'cli-hitl-1',
    prompt: 'check',
    executionMode: 'hitl',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(captured[1].includes('--autopilot'), false);
  assert.equal(captured[1].includes('--allow-all-tools'), false);
  assert.equal(rHitl.telemetry.requestedAgentMode, 'interactive');

  await runner.runTurn({
    sessionId: 'cli-ext-1',
    externalSessionId: 'desktop-cli-1',
    prompt: 'check external',
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(captured[2].includes('--autopilot'), false);
  assert.equal(captured[2].includes('--allow-all-tools'), false);
});

test('runner (SDK): enables streaming:true for interactive/Super Master turns with fallback, and omits streaming on isAsk', async (t) => {
  const seenOpts = [];
  let rejectFirstStreaming = true;
  class StreamingClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async createSession(opts) {
      seenOpts.push({ ...opts });
      if (rejectFirstStreaming && opts.streaming) {
        rejectFirstStreaming = false;
        throw new Error('Unknown option: streaming is not supported');
      }
      let emit = null;
      return {
        sessionId: `sdk-stream-${seenOpts.length}`,
        on(fn) { emit = fn; return () => {}; },
        async disconnect() {},
        async sendAndWait() {
          emit?.({ type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: 'streamed' } });
          emit?.({ type: 'session.idle', data: {} });
        },
      };
    }
  }
  const runner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'copilot',
    sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: StreamingClient }),
    logger: { warn() {}, info() {}, error() {} },
  });
  t.after(() => runner.stop());

  // 1. Direct chat requests streaming:true and retries cleanly if an older SDK rejects it
  const direct = await runner.runTurn({
    sessionId: 'direct-stream-1',
    prompt: 'hello',
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(direct.text, 'streamed');
  assert.equal(seenOpts[0].streaming, true);
  assert.equal('streaming' in seenOpts[1], false);

  // 2. Super Master main turn enables streaming:true
  await runner.runTurn({
    sessionId: 'sm-stream-1',
    prompt: 'status',
    executionMode: 'readonly',
    localEditPolicy: 'orchestrate_only',
    isSuperMasterMain: true,
    superMasterNativeAutopilot: true,
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(seenOpts[2].streaming, true);

  // 3. Background isAsk probe does not enable streaming
  await runner.runTurn({
    sessionId: 'ask-stream-1',
    prompt: 'check',
    isSuperMasterAsk: true,
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal('streaming' in seenOpts[3], false);
});

test('processCopilotJsonlEvent surfaces sanitized tool progress, shell output, and subagent hints without leaking text or lifecycle counts', () => {
  const state = { fullText: '', streamedMsgIds: new Set(), taskCompleteSummary: '', errors: [] };
  const deltas = [];
  const tools = [];
  const cb = {
    onDelta: (chunk) => deltas.push(chunk),
    onReset: () => {},
    onTool: (label, lifecycle) => tools.push({ label, lifecycle }),
  };

  processCopilotJsonlEvent({
    type: 'tool.execution_start',
    data: { toolCallId: 'sh-1', toolName: 'powershell', arguments: { command: 'npm test' } },
  }, state, cb);
  processCopilotJsonlEvent({
    type: 'tool.execution_progress',
    data: { toolCallId: 'sh-1', progressMessage: 'Running 12/40 suites' },
  }, state, cb);
  const fakeTok = ['ghp', '1234567890'.repeat(4)].join('_');
  processCopilotJsonlEvent({
    type: 'tool.shell_output',
    data: { toolCallId: 'sh-1', text: `\n  \n✔ pass 12 ${fakeTok}\n   ` },
  }, state, cb);
  processCopilotJsonlEvent({
    type: 'subagent.started',
    data: { agentId: 'sub-1', agentDisplayName: 'explore' },
  }, state, cb);
  processCopilotJsonlEvent({
    type: 'assistant.message_delta',
    agentId: 'sub-1',
    data: { deltaContent: 'SUBAGENT_SECRET_TEXT' },
  }, state, cb);
  processCopilotJsonlEvent({
    type: 'tool.execution_start',
    agentId: 'sub-1',
    data: { toolCallId: 'sub-t1', toolName: 'grep', arguments: { pattern: 'streaming' } },
  }, state, cb);

  assert.equal(deltas.length, 0, 'subagent text must never leak into main assistant deltas');
  assert.equal(state.fullText, '');
  const progressEntry = tools.find((e) => e.label.includes('Running 12/40 suites'));
  assert.ok(progressEntry, 'tool.execution_progress must surface live progress');
  assert.equal(progressEntry.lifecycle, undefined, 'progress updates must not emit ToolTrace lifecycle steps');
  const shellEntry = tools.find((e) => e.label.startsWith('powershell：'));
  assert.ok(shellEntry, 'tool.shell_output must surface last printable line');
  assert.equal(shellEntry.lifecycle, undefined);
  assert.doesNotMatch(shellEntry.label, /ghp_1234567890/, 'shell output progress must redact secrets');
  const subToolEntry = tools.find((e) => e.label.includes('子代理 explore（第 1 步）：正在调用 grep'));
  assert.ok(subToolEntry, 'subagent tool_start must surface throttled display-only hint with step count prefix');
  assert.equal(subToolEntry.lifecycle, undefined, 'subagent hints must not inflate root ToolTrace counts');
});

test('processCopilotJsonlEvent tracks per-subagent step counts across throttle windows, long details, and completion', () => {
  const tools = [];
  const state = { fullText: '', sawToolRound: false };
  const cb = {
    onDelta() {},
    onReset() {},
    onTool: (label, lifecycle) => tools.push({ label, lifecycle }),
  };

  processCopilotJsonlEvent({
    type: 'subagent.started',
    data: { agentId: 'critic-1', agentDisplayName: 'critic-pr2' },
  }, state, cb);

  // Step 1 emits immediately; steps 2 and 3 inside the 1.5s throttle window still increment the counter.
  processCopilotJsonlEvent({
    type: 'tool.execution_start',
    agentId: 'critic-1',
    data: { toolCallId: 'c1', toolName: 'view', arguments: { path: `${'segment/'.repeat(20)}runner.mjs` } },
  }, state, cb);
  processCopilotJsonlEvent({
    type: 'tool.execution_start',
    agentId: 'critic-1',
    data: { toolCallId: 'c2', toolName: 'report_intent', arguments: {} },
  }, state, cb);
  processCopilotJsonlEvent({
    type: 'tool.execution_start',
    agentId: 'critic-1',
    data: { toolCallId: 'c3', toolName: 'grep', arguments: { pattern: 'foo' } },
  }, state, cb);
  processCopilotJsonlEvent({
    type: 'tool.execution_start',
    agentId: 'critic-1',
    data: { toolCallId: 'c4', toolName: 'view', arguments: { path: 'b.py' } },
  }, state, cb);

  // Advance past SUBAGENT_HINT_THROTTLE_MS to verify step 4 reflects all non-lifecycle calls.
  state.lastSubagentHintAt = Date.now() - 2000;
  processCopilotJsonlEvent({
    type: 'tool.execution_start',
    agentId: 'critic-1',
    data: { toolCallId: 'c5', toolName: 'powershell', arguments: { description: 'Run pytest' } },
  }, state, cb);

  state.lastSubagentHintAt = Date.now() - 2000;
  processCopilotJsonlEvent({
    type: 'assistant.intent',
    agentId: 'critic-1',
    data: { intent: '复核测试覆盖率' },
  }, state, cb);

  processCopilotJsonlEvent({
    type: 'subagent.completed',
    data: { agentId: 'critic-1', agentDisplayName: 'critic-pr2' },
  }, state, cb);

  // Trailing non-counting events after completion must not repopulate state.activeSubagents.
  processCopilotJsonlEvent({
    type: 'assistant.message_delta',
    agentId: 'critic-1',
    data: { deltaContent: 'trailing text' },
  }, state, cb);
  processCopilotJsonlEvent({
    type: 'tool.execution_complete',
    agentId: 'critic-1',
    data: { toolCallId: 'c5', success: true },
  }, state, cb);
  assert.equal(state.activeSubagents.has('critic-1'), false, 'trailing subagent events must not repopulate activeSubagents');

  assert.equal(tools[0].label, '子代理启动：critic-pr2');
  assert.match(tools[1].label.slice(0, 160), /^子代理 critic-pr2（第 1 步）：正在调用 view：/, 'step badge must survive 160-char wire truncation');
  assert.equal(tools[2].label, '子代理 critic-pr2（第 4 步）：正在调用 powershell：Run pytest');
  assert.equal(tools[3].label, '子代理 critic-pr2（第 4 步）：复核测试覆盖率');
  assert.equal(tools[4].label, '子代理完成：critic-pr2（共 4 步）');
  assert.ok(tools.every((entry) => entry.lifecycle === undefined), 'subagent hints must never emit root ToolTrace lifecycle');
});

test('runner (SDK & CLI): Copilot Fleet mode invokes session.rpc.fleet.start with stripped /fleet prompt, falls back safely, and skips readonly', async (t) => {
  assert.equal(stripFleetSlashPrefix('/fleet  parallelize unit tests'), 'parallelize unit tests');
  assert.equal(stripFleetSlashPrefix('  /FLEET\nbuild A and B'), 'build A and B');
  assert.equal(stripFleetSlashPrefix('/fleet'), '');
  assert.equal(stripFleetSlashPrefix('normal prompt'), 'normal prompt');

  const fleetCalls = [];
  const sendCalls = [];
  let fleetBehavior = 'ok';
  class FleetClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async createSession() {
      let emit = null;
      return {
        sessionId: 'sdk-fleet-1',
        on(fn) { emit = fn; return () => {}; },
        async disconnect() {},
        rpc: {
          fleet: {
            async start(params) {
              fleetCalls.push(params);
              if (fleetBehavior === 'not_started') return { started: false };
              if (fleetBehavior === 'unsupported') throw new Error('RPC method not found: session.fleet.start');
              if (fleetBehavior === 'runtime_err') throw new Error('fleet subagent quota exceeded');
              if (fleetBehavior === 'unsupported_after_tool') {
                emit?.({ type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'edit' } });
                throw new Error('RPC method not found');
              }
              emit?.({ type: 'assistant.message', data: { content: `fleet:${params.prompt}` } });
              emit?.({ type: 'session.idle', data: {} });
              return { started: true };
            },
          },
        },
        async sendAndWait(req) {
          sendCalls.push(req);
          emit?.({ type: 'assistant.message', data: { content: `send:${req.prompt}` } });
          emit?.({ type: 'session.idle', data: {} });
        },
      };
    }
  }

  const runner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'copilot',
    sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: FleetClient }),
    logger: { warn() {}, info() {}, error() {} },
  });
  t.after(() => runner.stop());

  // 1. Happy path: fleet.start receives wait:true and stripped prompt
  const rOk = await runner.runTurn({
    sessionId: 'hub-fleet-ok',
    prompt: '/fleet run A and B in parallel',
    fleetMode: true,
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(rOk.text, 'fleet:run A and B in parallel');
  assert.equal(fleetCalls.length, 1);
  assert.equal(fleetCalls[0].wait, true);
  assert.equal(fleetCalls[0].prompt, 'run A and B in parallel');
  assert.equal(sendCalls.length, 0);

  // 2. started:false falls back to sendAndWait
  fleetBehavior = 'not_started';
  const rFallback1 = await runner.runTurn({
    sessionId: 'hub-fleet-fallback-1',
    prompt: '/fleet fallback task',
    fleetMode: true,
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(rFallback1.text, 'send:fallback task');
  assert.equal(sendCalls.length, 1);

  // 3. Unsupported RPC error before output falls back to sendAndWait
  fleetBehavior = 'unsupported';
  const rFallback2 = await runner.runTurn({
    sessionId: 'hub-fleet-fallback-2',
    prompt: 'regular fleet prompt',
    fleetMode: true,
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(rFallback2.text, 'send:regular fleet prompt');
  assert.equal(sendCalls.length, 2);

  // 3b. Bare /fleet on fallback never sends empty prompt to sendAndWait
  const rBareFallback = await runner.runTurn({
    sessionId: 'hub-fleet-bare',
    prompt: '/fleet',
    fleetMode: true,
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(rBareFallback.text, 'send:/fleet');
  assert.equal(sendCalls.length, 3);

  // 3c. Non-unsupported runtime error mentioning "fleet" must NOT fall back to sendAndWait
  fleetBehavior = 'runtime_err';
  await assert.rejects(
    () => runner.runTurn({
      sessionId: 'hub-fleet-runtime-err',
      prompt: 'do work',
      fleetMode: true,
      executionMode: 'autopilot',
      workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
      onDelta() {},
      onTool() {},
    }),
    /fleet subagent quota exceeded/,
  );
  assert.equal(sendCalls.length, 3, 'runtime error mentioning fleet must not silently re-run via sendAndWait');

  // 3d. Unsupported error AFTER tool activity must NOT fall back and re-run side effects
  fleetBehavior = 'unsupported_after_tool';
  await assert.rejects(
    () => runner.runTurn({
      sessionId: 'hub-fleet-after-tool',
      prompt: 'edit file',
      fleetMode: true,
      executionMode: 'autopilot',
      workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
      onDelta() {},
      onTool() {},
    }),
    /method not found/,
  );
  assert.equal(sendCalls.length, 3, 'must not fall back after tool activity has occurred');

  // 4. Readonly mode never invokes fleet.start
  fleetBehavior = 'ok';
  const beforeFleetCount = fleetCalls.length;
  const rReadonly = await runner.runTurn({
    sessionId: 'hub-fleet-ro',
    prompt: '/fleet inspect only',
    fleetMode: true,
    executionMode: 'readonly',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(fleetCalls.length, beforeFleetCount, 'readonly turn must not start fleet');
  assert.equal(rReadonly.text, 'send:/fleet inspect only');

  // 5. CLI backend passes --fleet and strips /fleet prefix
  const cliArgs = [];
  const cliRunner = createCopilotRunner({
    engine: 'cli',
    copilotBin: 'cli-for-test',
    sessionMapPath: '',
    spawnImpl(_bin, args) {
      cliArgs.push(args);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ type: 'assistant.message', data: { content: 'cli-fleet-ok' } })}\n`);
        child.stdout.end();
        child.emit('close', 0);
      });
      return child;
    },
  });
  const rCli = await cliRunner.runTurn({
    sessionId: 'cli-fleet-1',
    prompt: '/fleet parallel check',
    fleetMode: true,
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(rCli.text, 'cli-fleet-ok');
  assert.equal(cliArgs[0].includes('--fleet'), true);
  assert.equal(cliArgs[0][cliArgs[0].indexOf('-p') + 1], 'parallel check');
});

test('runner (SDK): Fleet mode keeps turn and preToolUse hooks active until background subagents and wake-up wave finish', async (t) => {
  const preToolDecisions = [];
  let capturedHooks = null;
  let emit = null;
  let scenario = 'wave2';

  const runner = createCopilotRunner({
    engine: 'sdk',
    sessionMapPath: '',
    sdkLoader: async () => ({
      CopilotClient: class FakeFleetDrainClient {
        async start() {}
        async stop() {}
        async createSession(opts) {
          capturedHooks = opts.hooks;
          return {
            sessionId: 'sdk-fleet-drain-1',
            on(cb) { emit = cb; return () => {}; },
            async sendAndWait() { throw new Error('should not fall back to sendAndWait'); },
            async abort() {},
            rpc: {
              fleet: {
                async start() {
                  if (scenario === 'wave2') {
                    emit({ type: 'subagent.started', data: { toolCallId: 'sub-1', agentName: 'worker-a', agentDisplayName: 'Worker A' } });
                    emit({ type: 'subagent.started', data: { toolCallId: 'sub-2', agentName: 'worker-b', agentDisplayName: 'Worker B' } });
                    emit({ type: 'assistant.message', data: { messageId: 'm-wave1', content: 'Waiting for Wave 1 subagents.' } });
                    setTimeout(() => {
                      emit({ type: 'subagent.completed', data: { toolCallId: 'sub-1', agentName: 'worker-a', agentDisplayName: 'Worker A' } });
                      // Intermediate idle while sub-2 is still running must not end the Hub turn.
                      emit({ type: 'session.idle', data: {} });
                    }, 15);
                    setTimeout(() => {
                      emit({ type: 'subagent.completed', data: { toolCallId: 'sub-2', agentName: 'worker-b', agentDisplayName: 'Worker B' } });
                      emit({ type: 'assistant.turn_start', data: {} });
                      preToolDecisions.push(capturedHooks.onPreToolUse({ toolName: 'read_agent' }));
                      emit({ type: 'tool.execution_start', data: { toolCallId: 't-read', toolName: 'read_agent' } });
                      emit({ type: 'tool.execution_complete', data: { toolCallId: 't-read', toolName: 'read_agent', success: true } });
                      preToolDecisions.push(capturedHooks.onPreToolUse({ toolName: 'task_complete' }));
                      emit({ type: 'assistant.message', data: { messageId: 'm-wave2', content: 'Wave 2 complete' } });
                      emit({ type: 'session.idle', data: {} });
                    }, 35);
                    return { started: true };
                  }
                  if (scenario === 'bg_changed') {
                    emit({ type: 'session.background_tasks_changed', data: {} });
                    setTimeout(() => {
                      preToolDecisions.push(capturedHooks.onPreToolUse({ toolName: 'view' }));
                      emit({ type: 'assistant.message', data: { messageId: 'm-bg', content: 'Background task finished' } });
                      emit({ type: 'session.idle', data: {} });
                    }, 20);
                    return { started: true };
                  }
                  if (scenario === 'autopilot_stopped_then_idle') {
                    emit({ type: 'subagent.started', data: { toolCallId: 'sub-ap', agentName: 'worker-ap', agentDisplayName: 'Worker AP' } });
                    emit({ type: 'session.background_tasks_changed', data: {} });
                    emit({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
                    setTimeout(() => {
                      emit({ type: 'subagent.completed', data: { toolCallId: 'sub-ap', agentName: 'worker-ap', agentDisplayName: 'Worker AP' } });
                      emit({ type: 'assistant.message', data: { messageId: 'm-ap', content: 'Autopilot drained cleanly' } });
                      emit({ type: 'session.idle', data: { mode: 'autopilot' } });
                    }, 20);
                    return { started: true };
                  }
                  if (scenario === 'terminal_before_return') {
                    emit({ type: 'subagent.started', data: { toolCallId: 'sub-err', agentName: 'worker-err', agentDisplayName: 'Worker Err' } });
                    emit({ type: 'session.error', data: { message: 'fleet boom' } });
                    return { started: true };
                  }
                  emit({ type: 'subagent.started', data: { toolCallId: 'sub-abort', agentName: 'worker-c', agentDisplayName: 'Worker C' } });
                  return { started: true };
                },
              },
            },
          };
        }
        async resumeSession() { throw new Error('not expected'); }
      },
    }),
  });
  t.after(() => runner.dispose?.());

  const toolHints = [];
  const waveResult = await runner.runTurn({
    sessionId: 'hub-fleet-drain-wave2',
    prompt: '/fleet run wave 1 then wave 2',
    fleetMode: true,
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool(hint) { toolHints.push(hint); },
  });
  assert.equal(waveResult.text, 'Wave 2 complete');
  assert.equal(preToolDecisions.length, 2, 'Wave 2 tools must invoke active preToolUse hook');
  assert.equal(preToolDecisions.every((d) => !d || d.permissionDecision !== 'deny'), true,
    'preToolUse must not deny Wave 2 tools with "Copilot turn is no longer active."');
  assert.equal(toolHints.some((h) => /等待 2 个后台子代理完成/.test(h)), true);

  scenario = 'bg_changed';
  preToolDecisions.length = 0;
  const bgResult = await runner.runTurn({
    sessionId: 'hub-fleet-drain-bg',
    prompt: 'run bg task',
    fleetMode: true,
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(bgResult.text, 'Background task finished');
  assert.equal(preToolDecisions.length, 1);
  assert.equal(!preToolDecisions[0] || preToolDecisions[0].permissionDecision !== 'deny', true);

  scenario = 'autopilot_stopped_then_idle';
  const apResult = await runner.runTurn({
    sessionId: 'hub-fleet-drain-ap',
    prompt: 'run autopilot fleet',
    fleetMode: true,
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  });
  assert.equal(apResult.text, 'Autopilot drained cleanly');

  scenario = 'terminal_before_return';
  await assert.rejects(
    runner.runTurn({
      sessionId: 'hub-fleet-drain-err',
      prompt: 'run fleet error before return',
      fleetMode: true,
      workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
      onDelta() {},
      onTool() {},
    }),
    /fleet boom/,
  );

  scenario = 'abort';
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('user stopped fleet')), 20);
  await assert.rejects(
    () => runner.runTurn({
      sessionId: 'hub-fleet-drain-abort',
      prompt: 'long fleet task',
      fleetMode: true,
      executionMode: 'autopilot',
      workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
      signal: ac.signal,
      onDelta() {},
      onTool() {},
    }),
    /已取消执行|user stopped fleet|cancelled|aborted/i,
  );
});

test('createCopilotHubBridge resolves host-level relayOnly from COPILOT_HUB_RELAY_ONLY, WEB_AGENT_HUB_RELAY_ONLY, and overrides while preserving local workspaceMode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-relay-env-'));
  try {
    const baseEnv = {
      COPILOT_HUB_URL: 'https://hub.example.test',
      COPILOT_HUB_HOST_ID: 'copilot-relay-test',
      COPILOT_HUB_HOST_TOKEN: 'tok-test',
      COPILOT_HUB_WORKSPACES_ROOT: tmpDir,
    };

    const bridgeSpecific = createCopilotHubBridge({ ...baseEnv, COPILOT_HUB_RELAY_ONLY: '1' });
    assert.equal(bridgeSpecific.relayOnly, true);
    assert.equal(bridgeSpecific.workspaceMode, 'local');
    assert.equal(bridgeSpecific._buildHeartbeatCapabilities({}).relayOnly, true);

    const bridgeGlobal = createCopilotHubBridge({ ...baseEnv, WEB_AGENT_HUB_RELAY_ONLY: 'true' });
    assert.equal(bridgeGlobal.relayOnly, true);
    assert.equal(bridgeGlobal.workspaceMode, 'local');

    const bridgeOverrideOff = createCopilotHubBridge({
      ...baseEnv,
      WEB_AGENT_HUB_RELAY_ONLY: '1',
      COPILOT_HUB_RELAY_ONLY: '0',
    });
    assert.equal(bridgeOverrideOff.relayOnly, false);

    const bridgeExplicit = createCopilotHubBridge(
      { ...baseEnv, COPILOT_HUB_RELAY_ONLY: '0' },
      { relayOnly: true },
    );
    assert.equal(bridgeExplicit.relayOnly, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});



