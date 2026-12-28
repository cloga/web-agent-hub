import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCordisRunner } from '../src/runtime.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import {
  createRearviewLedger,
  freezeSnapshot,
  summarizeFootprints,
} from '../../shared/rearview.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeTestDir(t, label) {
  const dir = path.join(__dirname, `.tmp-${label}-${crypto.randomBytes(4).toString('hex')}`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('DSH Cordis runner + WebAgentHubBridge records privacy-safe Rearview footprints across tool start/finish without name on finish', async (t) => {
  const dir = makeTestDir(t, 'dsh-rearview');
  const recorded = [];
  const ledger = createRearviewLedger({
    dir,
    enabled: true,
    flushIntervalMs: 0,
    onRecord: (rec) => recorded.push(rec),
  });

  const listeners = new Map();
  const emit = (eventName, ...args) => {
    for (const fn of listeners.get(eventName) || []) fn(...args);
  };
  const session = { id: 'dsh-rearview-native-1' };
  const secretPath = '/home/bob/classified-repo/passwords.txt';
  const secretMcpTool = 'mcp__corp_vault_prod__get_secret_key';
  const secretPrompt = 'CONFIDENTIAL_DSH_PROMPT_TOKEN_42';

  let turnDone = Promise.resolve();
  const agent = {
    session,
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    followup() {
      turnDone = (async () => {
        emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
        // DSH emits tool/call with name, and tool/result with only callId (no name).
        emit('session/event', session, {
          type: 'tool/call',
          time: 100,
          data: { turn: 1, callId: 'dsh-c1', name: 'read_file', arguments: { path: secretPath } },
        });
        emit('session/event', session, {
          type: 'tool/result',
          time: 120,
          data: { turn: 1, callId: 'dsh-c1', message: { toolCallId: 'dsh-c1', content: [{ type: 'text', text: 'ok' }] } },
        });
        // First edit fails, second edit succeeds -> monotonic degradation keeps 'edit!'.
        emit('session/event', session, {
          type: 'tool/call',
          time: 130,
          data: { turn: 1, callId: 'dsh-c2', name: 'edit_file', arguments: { path: secretPath } },
        });
        emit('session/event', session, {
          type: 'tool/result',
          time: 140,
          data: { turn: 1, callId: 'dsh-c2', error: { message: `EACCES ${secretPath}` } },
        });
        emit('session/event', session, {
          type: 'tool/call',
          time: 150,
          data: { turn: 1, callId: 'dsh-c3', name: 'edit_file', arguments: { path: secretPath } },
        });
        emit('session/event', session, {
          type: 'tool/result',
          time: 160,
          data: { turn: 1, callId: 'dsh-c3', message: { toolCallId: 'dsh-c3', content: [{ type: 'text', text: 'patched' }] } },
        });
        // User-installed private MCP server tool collapses strictly to 'mcp'.
        emit('session/event', session, {
          type: 'tool/call',
          time: 170,
          data: { turn: 1, callId: 'dsh-c4', name: secretMcpTool, arguments: { key: 'top-secret' } },
        });
        emit('session/event', session, {
          type: 'tool/result',
          time: 180,
          data: { turn: 1, callId: 'dsh-c4', message: { toolCallId: 'dsh-c4', content: [{ type: 'text', text: 'val' }] } },
        });
        emit('session/event', session, {
          type: 'assistant/message',
          data: { turn: 1, content: [{ type: 'text', text: `Updated ${secretPath}` }] },
        });
        emit('session/event', session, {
          type: 'turn/end',
          data: { turn: 1, reason: { kind: 'completed' } },
        });
      })();
    },
    whenIdle() {
      return turnDone;
    },
  };

  const ctx = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: {
      get: () => agent,
      open: async () => agent,
    },
  };

  const runner = createCordisRunner(ctx);
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'dsh-rearview-host',
    hostToken: 'fixture-token',
    displayName: 'DSH Rearview Host',
    adapterType: 'dsh',
    workspacesBaseRoot: dir,
    rearview: ledger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, messageId: 'm-dsh-1' }) }),
    runner,
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = () => true;

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    hostId: 'dsh-rearview-host',
    sessionId: 'sess-dsh-rv-1',
    turnId: 'turn-dsh-rv-1',
    payload: {
      dshSessionId: session.id,
      prompt: secretPrompt,
      executionMode: 'autopilot',
      member: { memberId: 'owner-1', role: 'owner' },
    },
  }, { fromHub: true });

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].chain, 'turn>read>edit!>mcp>provider>persist');
  assert.equal(recorded[0].mark, '✓');
  assert.equal(recorded[0].local.sessionId, 'sess-dsh-rv-1');
  assert.match(recorded[0].ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);

  const rawDisk = fs.readFileSync(ledger.filePath, 'utf8');
  const frozen = freezeSnapshot(ledger.filePath);
  for (const output of [rawDisk, frozen]) {
    assert.equal(output.includes(secretPrompt), false);
    assert.equal(output.includes('classified-repo'), false);
    assert.equal(output.includes('passwords.txt'), false);
    assert.equal(output.includes('corp_vault_prod'), false);
    assert.equal(output.includes('get_secret_key'), false);
    assert.equal(output.includes('EACCES'), false);
  }
  assert.equal(frozen.includes('sess-dsh-rv-1'), false);

  const summary = summarizeFootprints(ledger.filePath);
  assert.equal(summary.total, 1);
  assert.equal(summary.marks['✓'], 1);
  assert.equal(summary.waypoints.mcp.ok, 1);
  assert.equal(summary.waypoints.edit.failed, 1);
});

test('DSH shared bridge records persist failure honestly with persist! and chain mark !', async (t) => {
  const dir = makeTestDir(t, 'dsh-rearview-persist-fail');
  const recorded = [];
  const ledger = createRearviewLedger({
    dir,
    enabled: true,
    flushIntervalMs: 0,
    onRecord: (rec) => recorded.push(rec),
  });

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'dsh-rearview-fail',
    hostToken: 'fixture-token',
    displayName: 'DSH Rearview Fail',
    adapterType: 'dsh',
    workspacesBaseRoot: dir,
    rearview: ledger,
    fetchImpl: async () => ({ ok: false, status: 400, text: async () => 'bad request' }),
    runner: {
      async runTurn(ctx) {
        ctx.onDelta?.('reply');
        return { text: 'reply' };
      },
    },
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = () => true;

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    hostId: 'dsh-rearview-fail',
    sessionId: 'sess-dsh-fail',
    turnId: 'turn-dsh-fail',
    payload: { prompt: 'hello', executionMode: 'autopilot', member: { memberId: 'owner-1', role: 'owner' } },
  }, { fromHub: true });

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].chain, 'turn>provider>persist!');
  assert.equal(recorded[0].mark, '!');
});

test('DSH WebAgentHubBridge.stop() during an active turn flushes open Rearview chain honestly with ? to disk', async (t) => {
  const dir = makeTestDir(t, 'dsh-rearview-stop-open');
  const recorded = [];
  const ledger = createRearviewLedger({
    dir,
    enabled: true,
    flushIntervalMs: 60_000,
    staleCheckIntervalMs: 0,
    onRecord: (rec) => recorded.push(rec),
  });

  let markTurnStarted;
  const turnStarted = new Promise((resolve) => { markTurnStarted = resolve; });
  let observedSignalAborted = false;

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'dsh-rearview-stop',
    hostToken: 'fixture-token',
    displayName: 'DSH Rearview Stop',
    adapterType: 'dsh',
    workspacesBaseRoot: dir,
    rearview: ledger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    runner: {
      async runTurn(ctx) {
        ctx.onTool?.('Running shell…', { id: 'dsh-stop-call', phase: 'start', name: 'bash' });
        const approvalPromise = ctx.onApproval?.({ toolName: 'bash', summary: 'secret command' });
        markTurnStarted();
        await approvalPromise;
        await new Promise((resolve) => {
          if (ctx.signal.aborted) {
            observedSignalAborted = true;
            resolve();
            return;
          }
          ctx.signal.addEventListener('abort', () => {
            observedSignalAborted = true;
            resolve();
          }, { once: true });
        });
        throw new Error('aborted on stop');
      },
    },
  });
  bridge.publishToSession = () => true;

  const turnPromise = bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    hostId: 'dsh-rearview-stop',
    sessionId: 'sess-dsh-stop-1',
    turnId: 'turn-dsh-stop-1',
    payload: { prompt: 'run secret task', executionMode: 'hitl', member: { memberId: 'family-1', role: 'family' } },
  }, { fromHub: true });

  await turnStarted;
  bridge.stop();
  await turnPromise;

  assert.equal(observedSignalAborted, true);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].chain, 'turn>approval?>shell?');
  assert.equal(recorded[0].mark, '?');

  const frozen = freezeSnapshot(ledger.filePath);
  assert.match(frozen, /turn>approval\?>shell\?  \?$/);
  assert.equal(frozen.includes('sess-dsh-stop-1'), false);
  assert.equal(frozen.includes('secret'), false);
});
