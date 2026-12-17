import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { classifyComputeFailure, createComputeCatalog, parseComputeProfiles } from '../src/computeCatalog.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

const member = { memberId: 'owner', workspaceKey: 'owner', role: 'owner' };
const choice = (extra = {}) => ({ account: 'auto', model: 'auto', reasoningEffort: 'auto', ...extra });
const model = (id, efforts, multiplier, extra = {}) => ({
  id, supportedReasoningEfforts: efforts,
  ...(multiplier === undefined ? {} : { billing: { multiplier } }), ...extra,
});
const logger = { warn() {}, info() {} };
const providerError = (statusCode, errorType) => Object.assign(new Error('synthetic runtime failure'), {
  data: { statusCode, errorType },
});

function fixture(t, { alternateGrant = true, protocolVersion = 4, onSend, onOpen, prices } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-compute-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const ctx = { workspaceDir: root, computeRepo: 'org/repo', member };
  const profiles = parseComputeProfiles(JSON.stringify(['a', 'b'].map((id) => ({
    id, login: `account-${id}`, maxMultiplier: 2,
    grants: [{ memberId: id === 'b' && !alternateGrant ? 'other' : 'owner', workspace: root, repo: 'org/repo',
      allowSuperMaster: true }],
  }))));
  const accounts = {
    a: { token: 'fixture-a-credential', listed: [
      model('shared', ['low', 'medium'], 1),
      model('a-only', ['high'], 2),
      model('disabled', ['max'], 0, { policy: { state: 'disabled' } }),
      model('unknown-price', ['max']),
    ] },
    b: { token: 'fixture-b-credential', listed: [model('shared', ['medium', 'high'], 1), model('b-only', ['xhigh'], 2)] },
  };
  if (prices) prices(accounts);
  const calls = [];
  let version = 'fixture-runtime-1';
  let clients = 0;
  let sessions = 0;
  const byToken = (token) => Object.entries(accounts).find(([, a]) => a.token === token)?.[0];
  class Client {
    constructor(options) {
      this.id = ++clients;
      this.options = options;
      this.rpc = {
        account: {
          getAllUsers: async () => {
            calls.push(['accounts']);
            return Object.entries(accounts).map(([id, { token }]) => ({
              authInfo: { type: 'user', host: 'github.com', login: `account-${id}` }, selectionId: `selector-${id}`, token,
            }));
          },
          getQuota: async (request) => {
            calls.push(['quota', request]);
            const remainingPercentage = !request.selectionId ? 75 : request.selectionId === 'selector-a' ? 50 : undefined;
            return { quotaSnapshots: { chat: { remainingPercentage } } };
          },
        },
        models: { list: async (request) => {
          calls.push(['models', request]);
          return { models: accounts[request.selectionId.slice(-1)].listed };
        } },
      };
    }
    async start() {}
    async stop() {}
    async forceStop() {}
    async ping() {}
    async getStatus() { return { version, protocolVersion }; }
    async createSession(opts) { return this.open(`sdk-${++sessions}`, opts, false); }
    async resumeSession(sid, opts) { return this.open(sid, opts, true); }
    async open(sid, opts, resuming) {
      const account = byToken(opts.github?.token);
      if (opts.enableSessionStore === false && !opts.model) {
        calls.push(['probe', account]);
        return {
          disconnect: async () => {},
          rpc: { model: {
            list: async () => ({ list: accounts[account].listed.filter(({ id }) => id !== 'only-in-client') }),
            getSelectionPolicy: async () => {
              calls.push(['policy', account]);
              return { ready: true, models: accounts[account].listed.map(({ id, supportedReasoningEfforts }) => ({
                modelId: id, needsEnablement: id === 'needs-enable', reasoningEfforts: supportedReasoningEfforts,
              })) };
            },
          } },
        };
      }
      calls.push(['open', { sid, account, resuming, client: this.id, opts, env: this.options.env }]);
      await onOpen?.(opts, { account, resuming });
      let listener;
      const emit = (type, data) => listener?.({ type, data });
      return {
        sessionId: sid, on: (fn) => { listener = fn; return () => { listener = null; }; },
        abort: async () => {}, disconnect: async () => {},
        rpc: {
          metadata: { contextInfo: async () => ({ contextInfo: { compactionThreshold: 81_000, promptTokenLimit: 100_000 } }) },
          eventLog: { read: async () => ({ cursorStatus: 'ok', events: [] }) },
        },
        async sendAndWait() {
          calls.push(['send', { sid, account, opts }]);
          if (await onSend?.({ account, emit, opts }) === false) return;
          emit('assistant.message_delta', { deltaContent: 'ok' });
          emit('session.idle', {});
        },
      };
    }
  }
  const runner = createCopilotRunner({
    copilotBin: 'copilot', computeProfiles: profiles, sdkLoader: async () => ({ CopilotClient: Client }),
    startupMaxRetries: 0, sessionMapPath: path.join(root, 'bindings.json'), logger,
  });
  t.after(() => runner.stop());
  const turn = (selection, extra = {}) => runner.runTurn({
    ...ctx, sessionId: 'chat', prompt: 'fixture', computeSelection: selection, ...extra,
  });
  const events = (name) => calls.filter(([type]) => type === name).map(([, data]) => data);
  return { Client, profiles, ctx, events, accounts, runner, turn, setVersion: (v) => { version = v; } };
}

test('bridge scopes compute to the locally verified repo and rejects unsupported hosts', async (t) => {
  const { ctx, runner } = fixture(t);
  fs.mkdirSync(path.join(ctx.workspaceDir, '.git'));
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    adapterType: 'copilot-cli',
    runner,
    inspectGitWorkspace: async () => ({ remoteHost: 'github.com', repo: 'Org/Repo' }),
  });
  const payload = { computeSelection: choice(), projectRepo: { repo: 'org/repo' }, isSuperMaster: true };
  assert.deepEqual(await bridge._computeContext(payload, ctx.workspaceDir), {
    computeSelection: payload.computeSelection,
    computeRepo: 'org/repo',
    workspaceDir: fs.realpathSync(ctx.workspaceDir),
    computeIsSuperMaster: true,
  });
  const mismatched = await bridge._computeContext({ ...payload, projectRepo: { repo: 'org/other' } }, ctx.workspaceDir);
  assert.equal(mismatched.computeRepo, undefined);
  bridge.adapterType = 'dsh';
  await assert.rejects(bridge._computeContext(payload, ctx.workspaceDir), {
    code: 'COPILOT_COMPUTE_CONFLICT',
    computeConflict: { axis: 'account', reason: 'unsupported_runtime' },
    failurePhase: 'pre_start',
    zeroSideEffect: true,
  });
});

test('background SDK catalog is account-scoped, single-flight, TTL-bound and preserves unknown quota and entitlement', async (t) => {
  const { Client, profiles, ctx, events, accounts, setVersion } = fixture(t);
  let time = 0;
  const catalog = createComputeCatalog({ profiles, withClient: (use) => use(new Client(), 'sdk-a'),
    now: () => time, logger });
  t.after(() => catalog.stop());
  assert.deepEqual(catalog.snapshot(), [{ account: 'a', models: null, quota: null }, { account: 'b', models: null, quota: null }]);
  const initial = catalog.refresh();
  assert.equal(catalog.refresh(), initial);
  await initial;
  assert.deepEqual(events('probe'), ['a', 'b']);
  assert.deepEqual(events('policy'), ['a', 'b']);
  assert.deepEqual(events('models'), [{ selectionId: 'selector-a' }, { selectionId: 'selector-b' }]);
  assert.deepEqual(events('quota'), events('models'));
  const initialA = catalog.select(choice(), ctx);
  assert.equal(catalog.snapshot()[1].quota.chat.remainingPercentage, null);
  assert.equal(catalog.snapshot()[0].quota.chat.isUnlimitedEntitlement, null);
  assert.equal(catalog.snapshot()[0].models.find(({ id }) => id === 'unknown-price').multiplier, null);
  assert.ok(!JSON.stringify(catalog.snapshot()).includes('credential'));
  for (const id of ['disabled', 'unknown-price']) {
    assert.throws(() => catalog.select(choice({ model: id }), ctx), { computeConflict: { axis: 'model', reason: 'model_not_permitted' } });
  }
  time += 90_000;
  await catalog.refresh();
  assert.equal(events('models').length, 2);
  assert.equal(events('quota').length, 4);
  time = 600_001;
  assert.equal(catalog.snapshot()[0].models, null);
  await catalog.refresh();
  assert.equal(events('models').length, 4);
  accounts.a.token = 'fixture-a-rotated';
  catalog.authChanged();
  assert.equal(catalog.snapshot()[0].models, null);
  await catalog.refresh();
  assert.notEqual(catalog.select(choice(), ctx).generation, initialA.generation);
  const before = catalog.select(choice(), ctx).key;
  setVersion('fixture-runtime-2');
  await catalog.refresh();
  assert.notEqual(catalog.select(choice(), ctx).key, before);
});

test('3-axis matrix changes only auto dimensions and respects member, repo, data and role constraints', async (t) => {
  const { Client, profiles, ctx, events } = fixture(t, {
    protocolVersion: 3,
    prices: ({ a }) => a.listed.push(model('only-in-client', ['max'], 0)),
  });
  const catalog = createComputeCatalog({ profiles, withClient: (use) => use(new Client(), 'sdk-b'), logger });
  await catalog.refresh();
  assert.deepEqual(events('policy'), []);
  const cases = [
    [{}, ['a', 'shared', 'low']],
    [{ account: 'b' }, ['b', 'shared', 'medium']],
    [{ model: 'b-only' }, ['b', 'b-only', 'xhigh']],
    [{ reasoningEffort: 'xhigh' }, ['b', 'b-only', 'xhigh']],
    [{ account: 'b', model: 'shared' }, ['b', 'shared', 'medium']],
    [{ account: 'a', reasoningEffort: 'high' }, ['a', 'a-only', 'high']],
    [{ model: 'shared', reasoningEffort: 'high' }, ['b', 'shared', 'high']],
    [{ account: 'a', model: 'shared', reasoningEffort: 'medium' }, ['a', 'shared', 'medium']],
    [{ minimumReasoningEffort: 'xhigh' }, ['b', 'b-only', 'xhigh']],
  ];
  for (const [input, expected] of cases) {
    const result = catalog.select(choice(input), ctx);
    assert.deepEqual([result.profile, result.model, result.reasoningEffort], expected);
  }
  for (const [input, axis] of [
    [{ account: 'a', model: 'b-only' }, 'model'],
    [{ model: 'only-in-client' }, 'model'],
    [{ account: 'a', model: 'shared', reasoningEffort: 'high' }, 'reasoningEffort'],
    [{ model: 'shared', reasoningEffort: 'low', minimumReasoningEffort: 'medium' }, 'reasoningEffort'],
  ]) assert.throws(() => catalog.select(choice(input), ctx), (e) => e.computeConflict.axis === axis);
  for (const extra of [{ computeRepo: 'org/other' }, { computeRepo: undefined },
    { member: { ...member, memberId: 'guest' } }, { attachments: [{}] }]) {
    assert.throws(() => catalog.select(choice(), { ...ctx, ...extra }), { computeConflict: { axis: 'account', reason: 'account_not_authorized' } });
  }
  assert.equal(events('models').length, 2, 'routing and reads never add catalog RPCs');
});

test('Ask and Turn pools keep compute credentials and SDK session IDs isolated across profiles and rotation', async (t) => {
  const prior = process.env.COPILOT_GITHUB_TOKEN;
  process.env.COPILOT_GITHUB_TOKEN = 'fixture-process-credential';
  t.after(() => {
    if (prior === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
    else process.env.COPILOT_GITHUB_TOKEN = prior;
  });
  const { runner, turn, events, accounts } = fixture(t);
  const a = choice({ account: 'a', model: 'shared', reasoningEffort: 'medium' });
  const b = { ...a, account: 'b' };
  await assert.rejects(turn(a), { computeConflict: { axis: 'account', reason: 'catalog_or_quota_unavailable' } });
  assert.equal(events('accounts').length, 0);
  await runner.startComputeCatalog();

  const a1 = await turn(a);
  const a2 = await turn(a);
  const b1 = await turn(b);
  const a3 = await turn(a);
  assert.equal(a1.externalSessionId, a2.externalSessionId);
  assert.equal(a1.externalSessionId, a3.externalSessionId);
  assert.notEqual(b1.externalSessionId, a1.externalSessionId);
  await assert.rejects(turn(undefined, { externalSessionId: b1.externalSessionId }), { code: 'COPILOT_COMPUTE_CONFLICT' });

  for (const selection of [a, a, b]) await turn(selection, { isSuperMasterAsk: true, disableMcp: true });
  const [askA1, askA2, askB] = events('open').slice(-3);
  assert.equal(askA1.client, askA2.client);
  assert.notEqual(askA1.sid, askA2.sid);
  assert.notEqual(askA1.client, askB.client);
  assert.ok(events('open').every(({ opts, env }) => opts.policy.allowedModels[0] === 'shared'
    && env.COPILOT_GITHUB_TOKEN === undefined));
  assert.equal(events('accounts').length, 1, 'turns and Ask reuse the background catalog');

  accounts.a.token = 'fixture-a-rotated';
  await runner.invalidateAuthCache();
  await runner.startComputeCatalog();
  const a4 = await turn(a);
  assert.notEqual(a4.externalSessionId, a1.externalSessionId);
  await turn(a, { isSuperMasterAsk: true, disableMcp: true });
  const rotatedAsk = events('open').at(-1);
  assert.notEqual(rotatedAsk.client, askA1.client);
  assert.equal(rotatedAsk.opts.github.token, accounts.a.token);
  assert.ok(events('open').filter(({ account }) => account === 'b').every(({ sid, resuming }) =>
    !resuming || sid === b1.externalSessionId));
});

test('explicit 3-axis effort is never stripped but legacy SDK compatibility retry remains', async (t) => {
  const { runner, turn, events } = fixture(t, {
    onOpen: (opts) => { if (opts.reasoningEffort) throw new Error('Unsupported reasoningEffort'); },
  });
  await runner.startComputeCatalog();
  await assert.rejects(turn(choice({ account: 'a', model: 'shared', reasoningEffort: 'medium' })),
    { computeConflict: { reason: 'runtime_rejected_reasoning', axis: 'reasoningEffort' } });
  assert.equal(events('open').length, 1);
  assert.equal(events('send').length, 0);
  await turn(undefined, { model: 'shared', reasoningEffort: 'medium' });
  assert.deepEqual(events('open').map(({ opts }) => opts.reasoningEffort), ['medium', 'medium', undefined]);
});

for (const [status, errorType] of [[429, 'rate_limit'], [402, 'quota'], [401, 'authentication']]) {
  test(`structured ${status} refreshes the failed account and allows one eligible Auto retry before output`, async (t) => {
    const { runner, turn, events } = fixture(t, {
      onSend: ({ account }) => { if (account === 'a') throw providerError(status, errorType); },
    });
    await runner.startComputeCatalog();
    assert.equal((await turn(choice({ model: 'shared', reasoningEffort: 'medium' }))).text, 'ok');
    assert.deepEqual(events('send').map(({ account, opts }) => [account, opts.model, opts.reasoningEffort]),
      [['a', 'shared', 'medium'], ['b', 'shared', 'medium']]);
    assert.equal(new Set(events('open').map(({ sid }) => sid)).size, 2);
    await runner.startComputeCatalog();
    assert.ok(events('models').filter(({ selectionId }) => selectionId === 'selector-a').length > 1);
  });
}

test('a scoped account auth failure cannot invalidate the default composer quota', async (t) => {
  const { Client, runner, turn, events } = fixture(t, {
    onSend: () => { throw providerError(401, 'authentication'); },
  });
  runner.startQuotaPolling({ CopilotClient: Client });
  await runner.startComputeCatalog();
  const defaultQuota = runner.getCopilotQuota();
  assert.equal(defaultQuota.quotaSnapshots.chat.remainingPercentage, 75);

  await assert.rejects(turn(choice({ account: 'a' })), { computeFailure: 401 });
  assert.deepEqual(runner.getCopilotQuota(), defaultQuota);
  assert.equal(events('quota').filter(({ selectionId }) => !selectionId).length, 1);
});

test('a structured session.error survives the SDK event-only completion path', async (t) => {
  const { runner, turn, events } = fixture(t, {
    onSend: ({ account, emit }) => {
      if (account !== 'a') return;
      emit('session.error', { statusCode: 402, errorType: 'quota', message: 'synthetic quota decline' });
      return false;
    },
  });
  await runner.startComputeCatalog();
  assert.equal((await turn(choice())).text, 'ok');
  assert.deepEqual(events('send').map(({ account }) => account), ['a', 'b']);
});

test('warm Turn and fresh Ask callbacks fence retry even before SDK tool events', async (t) => {
  for (const [label, invoke] of Object.entries({
    tool: (opts) => opts.tools[0].handler({}),
    permission: (opts) => opts.onPermissionRequest({ kind: 'read' }),
    hook: (opts) => opts.hooks.onPreToolUse({ toolName: 'view' }),
    postTool: (opts) => opts.hooks.onPostToolUse({ toolCallId: 'fixture-tool' }),
    postToolFailure: (opts) => opts.hooks.onPostToolUseFailure({ toolCallId: 'fixture-tool' }),
    question: (opts) => opts.onUserInputRequest({ question: 'Continue?' }),
    ask: (opts) => opts.hooks.onPreToolUse({ toolName: 'view' }),
  })) {
    await t.test(label, async (sub) => {
      let warmed = label === 'ask';
      const { runner, turn, events } = fixture(sub, {
        onSend: async ({ account, opts }) => {
          if (!warmed || account !== 'a') return;
          await invoke(opts);
          throw providerError(429, 'rate_limit');
        },
      });
      await runner.startComputeCatalog();
      const options = label === 'ask' ? { isSuperMasterAsk: true, disableMcp: true } : {
        hubTools: [{ name: 'fixture_tool', execute: async () => 'ok' }],
        onQuestion: async () => ({ answer: 'yes' }),
      };
      if (label !== 'ask') await turn(choice(), options);
      warmed = true;
      await assert.rejects(turn(choice(), options), { computeFailure: 429 });
      assert.deepEqual(events('open').map(({ account }) => account), ['a']);
    });
  }
});

test('scoped Ask reports only attested terminal evidence for the entire retry', async (t) => {
  for (const [label, settings] of Object.entries({
    nonCompute: { terminal: 'failed' },
    abortedAfterError: { terminal: 'failed', abort: true },
    rateLimited: { terminal: 'failed', statusCode: 429, locked: true },
    alternateSuccess: { terminal: 'completed', statusCode: 429 },
    alternateCreateFailed: { terminal: 'failed', statusCode: 429, alternateOpenFails: true },
    alternateUnproven: { terminal: '', statusCode: 429, alternateSendFails: true },
    thrownWithoutEvidence: { terminal: '', statusCode: 429, locked: true, throws: true },
  })) {
    await t.test(label, async (sub) => {
      const controller = new AbortController();
      const evidence = [];
      const { runner, turn } = fixture(sub, {
        onOpen: (_opts, { account }) => {
          if (account === 'b' && settings.alternateOpenFails) throw new Error('SDK unavailable before send');
        },
        onSend: ({ account, emit }) => {
          emit('assistant.turn_start');
          if (account === 'b') {
            if (settings.alternateSendFails) throw new Error('Lost SDK connection during send');
            return;
          }
          if (settings.throws) throw providerError(settings.statusCode, 'rate_limit');
          emit('session.error', settings.statusCode
            ? { statusCode: settings.statusCode, errorType: 'rate_limit' } : { errorType: 'runtime' });
          if (settings.abort) controller.abort(new Error('Ask deadline'));
          return false;
        },
      });
      await runner.startComputeCatalog();
      const pending = turn(choice(settings.locked ? { account: 'a' } : {}), {
        isSuperMasterAsk: true, disableMcp: true, signal: controller.signal, onTool() {},
        askLifecycle: { submitted() {}, terminal: (value) => evidence.push(value) },
      });
      if (settings.terminal === 'completed') await pending;
      else {
        // The SDK doubles have no live connection to keep the unref'd evidence deadline alive.
        const keepAlive = setTimeout(() => {}, 3000);
        try { await assert.rejects(pending); } finally { clearTimeout(keepAlive); }
      }
      assert.deepEqual(evidence, settings.terminal ? [settings.terminal] : []);
    });
  }
});

test('a bounded scoped Ask posts the SDK failure witness to the Hub', async (t) => {
  const { ctx, runner } = fixture(t, {
    onSend: ({ emit }) => {
      emit('assistant.turn_start');
      emit('session.error', { errorType: 'runtime', message: 'Synthetic runtime error' });
      return false;
    },
  });
  await runner.startComputeCatalog();
  const requests = [];
  const askRuntimeId = randomUUID();
  const claimId = randomUUID();
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    hostId: 'target', askRuntimeId, runner, logger,
    getWorkspaceTree: () => [{ workspaceId: 'ws', path: ctx.workspaceDir, git: { repo: ctx.computeRepo } }],
    _githubContextForTurn: async () => null,
    _computeContext: async ({ computeSelection }) => ({ computeSelection, computeRepo: ctx.computeRepo }),
    _hubApiRequest: async (_method, _url, body) => {
      requests.push(body);
      return { ok: true, httpStatus: 200, data: { ok: true, claimId } };
    },
  });
  await bridge._handleSuperMasterAsk({
    hostId: 'target', payload: {
      runId: 'run', question: 'Synthetic Ask', member, boundedAsk: true, computeSelection: choice(),
      projectRepo: ctx.computeRepo, workspaceId: 'ws', workspacePath: ctx.workspaceDir, requiredMcp: '', timeoutMs: 2000,
      attempt: { hostId: 'target', runtimeId: askRuntimeId, id: randomUUID(), workspaceId: 'ws', repo: ctx.computeRepo,
        pathHash: createHash('sha256').update(ctx.workspaceDir).digest('hex'), toolScope: 'adapter-readonly-v1', requiredMcp: '' },
    },
  });
  assert.equal(requests.find(({ status }) => status === 'error')?.attempt.claimId, claimId);
  assert.deepEqual(requests.filter(({ kind }) => kind === 'attempt.terminal').map(({ attempt, outcome }) => [attempt.claimId, outcome]),
    [[claimId, 'failed']]);
});

test('scoped native resume requires a checkpoint for permanent SDK failures, not transient or account conflicts', async (t) => {
  let failure;
  const { runner, turn, events } = fixture(t, {
    onOpen: (_opts, { resuming }) => { if (resuming && failure) throw failure; },
  });
  const opts = { nativeContextEligible: true };
  const locked = choice({ account: 'a', model: 'shared', reasoningEffort: 'medium' });
  await runner.startComputeCatalog();
  const initial = await turn(locked, opts);
  assert.equal(initial.nativeContext, true);
  const resume = { ...opts, nativeContextSessionId: initial.externalSessionId, systemPrompt: 'Use a different warm session scope.' };
  await assert.rejects(turn({ ...locked, account: 'b' }, resume), { code: 'COPILOT_COMPUTE_CONFLICT' });
  failure = new Error('ECONNRESET');
  await assert.rejects(turn(locked, resume), { failurePhase: 'pre_start', zeroSideEffect: true, message: 'ECONNRESET' });
  failure = new Error('Session not found');
  await assert.rejects(turn(locked, resume), { failurePhase: 'native_context', zeroSideEffect: true });
  failure = null;
  await assert.rejects(turn(locked, resume), /needs a context checkpoint/);
  assert.equal(events('send').length, 1);
});

test('never retries locked, incompatible, unauthorized, MCP, or side-effecting attempts; stops at one retry', async (t) => {
  for (const [label, { selection, onSend, alternateGrant, expected }] of Object.entries({
    locked: { selection: { account: 'a' }, expected: ['a'] },
    incompatible: { selection: { model: 'a-only' }, expected: ['a'] },
    unauthorized: { alternateGrant: false, expected: ['a'] },
    mcp: { onSend: () => { throw Object.assign(new Error('MCP login required'), { data: { statusCode: 401, code: 'auth_required' } }); },
      expected: ['a'] },
    text: { onSend: ({ emit }) => { emit('assistant.message_delta', { deltaContent: 'partial' }); throw providerError(429, 'rate_limit'); },
      expected: ['a'] },
    tool: { onSend: ({ emit }) => { emit('tool.execution_start', { toolName: 'edit', toolCallId: 'x' }); throw providerError(402, 'quota'); },
      expected: ['a'] },
    both: { expected: ['a', 'b'] },
  })) {
    await t.test(label, async (sub) => {
      const f = fixture(sub, { alternateGrant, onSend: onSend || (() => { throw providerError(429, 'rate_limit'); }) });
      await f.runner.startComputeCatalog();
      await assert.rejects(f.turn(choice(selection)));
      assert.deepEqual(f.events('send').map(({ account }) => account), expected);
    });
  }
  assert.equal(classifyComputeFailure(new Error('429 rate limited')), null);
  assert.equal(classifyComputeFailure({ data: { statusCode: 401, errorType: 'authorization' } }), null);
  assert.equal(classifyComputeFailure({ data: { errorCode: 'no_account', errorType: 'authentication' } }).status, 401);
});
