import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { createCopilotRunner } from '../src/runner.mjs';
import { resolveAzureProfile } from '../../shared/azureAuth.mjs';
import { resolveGitHubProfile } from '../../shared/githubAuth.mjs';

function fixture(t, adapterType, runTurn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-direct-chat-'));
  const outputs = [];
  const events = [];
  const envelopes = new Map();
  const bridge = new WebAgentHubBridge({
    adapterType, hubUrl: 'https://hub.example', workspacesMap: { owner: root },
    azureAuthOptions: { homeDir: root }, githubAuthOptions: { homeDir: root },
    inspectGitWorkspaceImpl: async () => null,
    runTurnPreflightImpl: async () => ({ ok: true }),
    githubAuthController: { getCached: () => ({ profiles: [] }), probe: async () => ({ profiles: [] }), dispose() {} },
    staleTurnIdleMs: 100,
    fetchImpl: async (url, init) => {
      const request = new URL(url);
      if (request.pathname === '/api/hosts/azure/task-context') {
        const envelope = envelopes.get(request.searchParams.get('turnId'));
        return { ok: true, json: async () => ({ envelope, azureContext: envelope.payload.azureContext }) };
      }
      if (request.pathname === '/api/attachments/presign') return { ok: true, json: async () => ({ mode: 'inline' }) };
      if (request.pathname === '/api/attachments') {
        const { filename } = JSON.parse(init.body);
        outputs.push(filename);
        return { ok: true, json: async () => ({ attachmentId: filename, filename }) };
      }
      return { ok: true };
    },
    logger: { warn() {}, info() {}, error() {} },
    runner: { runTurn },
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => events.push({ sessionId, type, turnId, payload });
  t.after(() => {
    bridge.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, bridge, events, outputs,
    turn(turnId, payload = {}, opts) {
      const envelope = {
        type: 'turn.start', sessionId: 'session', hostId: bridge.hostId, turnId,
        payload: { prompt: 'A question', member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' }, ...payload },
      };
      envelopes.set(turnId, envelope);
      return bridge.handleEnvelope(envelope, opts);
    },
  };
}

test('direct Copilot question routes a scoped answer and cleans up on cancellation', async (t) => {
  const request = { question: 'Choose a format', choices: ['PDF'], allowFreeform: false };
  let waiting;
  let answer;
  const f = fixture(t, 'copilot-cli', async (ctx) => {
    const pending = ctx.onQuestion?.(request);
    waiting.resolve();
    assert.ok(pending, 'the bridge supplies the SDK question callback');
    answer = await pending;
    return { text: answer.answer };
  });
  waiting = Promise.withResolvers();
  const first = f.turn('ask');
  await waiting.promise;
  const event = f.events.find(({ type }) => type === 'turn.question_request');
  assert.ok(event);
  const { questionId, questions: [card] } = event.payload;
  assert.deepEqual(card.options, [{ label: 'PDF' }]);
  assert.equal(card.allowCustom, false);
  assert.deepEqual(f.bridge.reapStaleTurns(Date.now() + 200), []);
  const reply = {
    type: 'turn.question_answer', sessionId: 'session', turnId: 'ask',
    payload: { questionId, answers: [{ id: card.id, selected: ['PDF'] }] },
  };
  await f.bridge.handleEnvelope({ ...reply, turnId: 'different-turn' });
  assert.equal(f.bridge.pendingQuestions.size, 1);
  await f.bridge.handleEnvelope(reply);
  await first;
  assert.deepEqual(answer, { answer: 'PDF', wasFreeform: false });
  assert.equal(f.bridge.pendingQuestions.size, 0);

  request.allowFreeform = true;
  waiting = Promise.withResolvers();
  const freeform = f.turn('freeform', { executionMode: 'readonly' });
  await waiting.promise;
  const lastQuestion = f.events.find(({ type, turnId }) => type === 'turn.question_request' && turnId === 'freeform');
  assert.equal(lastQuestion.payload.questions[0].allowCustom, true);
  await f.bridge.handleEnvelope({
    ...reply, turnId: 'freeform',
    payload: { questionId: lastQuestion.payload.questionId, answers: [{ id: card.id, custom: ' Plain text ' }] },
  });
  await freeform;
  assert.deepEqual(answer, { answer: 'Plain text', wasFreeform: true });

  waiting = Promise.withResolvers();
  const second = f.turn('cancel');
  await waiting.promise;
  await f.bridge.handleEnvelope({ type: 'turn.cancel', sessionId: 'session', turnId: 'cancel', payload: {} });
  await second;
  assert.equal(f.bridge.pendingQuestions.size, 0);
  assert.ok(f.events.some(({ type, turnId }) => type === 'turn.error' && turnId === 'cancel'));
});

test('bridge requestWebQuestions registers Decision Inbox entry, sync-closes on web reply, and marks expired on timeout', async (t) => {
  const f = fixture(t, 'copilot-cli', async () => ({ text: 'ok' }));
  const apiCalls = [];
  f.bridge._hubApiRequest = async (method, urlPath, body) => {
    apiCalls.push({ method, urlPath, body });
    if (urlPath === '/api/decisions') {
      return { ok: true, data: { decision: { decisionId: `dec_q_${apiCalls.length}` } } };
    }
    return { ok: true, data: {} };
  };

  // 1) Normal reply in session sync-closes the created decision
  const p1 = f.bridge.requestWebQuestions({
    sessionId: 'sess_1',
    turnId: 'turn_1',
    questions: [{ id: 'ask_user', question: 'Pick one', options: [{ label: 'Alpha' }, { label: 'Beta' }], allowCustom: true }],
    timeoutMs: 5000,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apiCalls[0].urlPath, '/api/decisions');
  assert.equal(apiCalls[0].body.questionId.startsWith('q_'), true);
  assert.equal(apiCalls[0].body.options[0].label, 'Alpha');
  await f.bridge.handleEnvelope({
    type: 'turn.question_answer',
    sessionId: 'sess_1',
    turnId: 'turn_1',
    payload: { questionId: apiCalls[0].body.questionId, answers: [{ id: 'ask_user', selected: ['Alpha'] }] },
  });
  const res1 = await p1;
  assert.equal(res1.answers[0].selected[0], 'Alpha');
  await new Promise((r) => setTimeout(r, 10));
  const closeCall = apiCalls.find((c) => c.urlPath.includes('/dec_q_1/resolve'));
  assert.ok(closeCall);
  assert.equal(closeCall.body.action, 'resolve');
  assert.equal(closeCall.body.optionId, 'opt_0');

  // 2) Timeout marks decision mark_expired instead of dismissing it
  apiCalls.length = 0;
  await assert.rejects(
    () => f.bridge.requestWebQuestions({
      sessionId: 'sess_1',
      turnId: 'turn_2',
      questions: [{ id: 'ask_user', question: 'Timeout test', options: [{ label: 'Yes' }] }],
      timeoutMs: 30,
    }),
    /timed out/,
  );
  await new Promise((r) => setTimeout(r, 10));
  const expCall = apiCalls.find((c) => c.urlPath.includes('/resolve'));
  assert.ok(expCall);
  assert.equal(expCall.body.action, 'mark_expired');
});

for (const adapterType of ['copilot-cli', 'dsh']) {
  test(`${adapterType} skips workspace deliverable walks on 1:1 direct chat while preserving explicit links, attachments, and non-direct-chat scans`, async (t) => {
    const f = fixture(t, adapterType, async (ctx) => {
      if (ctx.turnId === 'read') {
        ctx.onTool('Read a file', { id: 'read', phase: 'start', name: 'view' });
        ctx.onTool('Finished reading', { id: 'read', phase: 'finish', success: true });
        ctx.onTool('Finished searching', { id: 'search', phase: 'finish', success: false });
        ctx.onTool('Search', { id: 'search', phase: 'start', name: 'grep' });
        ctx.onTool('Question', { id: 'question', phase: 'start', name: adapterType === 'dsh' ? 'ask_user_question' : 'ask_user' });
        ctx.onTool('Finished asking', { id: 'question', phase: 'finish' });
        if (adapterType === 'copilot-cli') {
          ctx.onTool('Task complete', { id: 'done', phase: 'start', name: 'task_complete' });
          ctx.onTool('Finished', { id: 'done', phase: 'finish' });
        }
      }
      if (ctx.turnId.startsWith('write')) {
        // Some transports report the lifecycle after the file already exists.
        fs.writeFileSync(path.join(f.root, `${ctx.turnId}.md`), 'new output');
        ctx.onTool('Shell completed', { id: 'write', phase: 'finish', name: 'powershell' });
      }
      if (ctx.turnId.startsWith('unknown')) {
        ctx.onTool('Finished unrecognized tool', { id: 'read', phase: 'finish' });
      }
      if (ctx.turnId === 'reference-new') {
        fs.writeFileSync(path.join(f.root, 'linked.md'), 'linked output');
        return { text: '[Report](linked.md)' };
      }
      if (ctx.turnId === 'explicit-att') {
        return { text: 'Attached directly', attachments: [{ attachmentId: 'att-1', filename: 'chart.png' }] };
      }
      return { text: ctx.turnId === 'reference' ? '[Report](prior.md)' : 'Reply' };
    });
    const root = fs.realpathSync(f.root);
    fs.writeFileSync(path.join(root, 'prior.md'), 'earlier report');
    fs.utimesSync(path.join(root, 'prior.md'), new Date(0), new Date(0));
    const now = Date.now() + 1000;
    t.mock.timers.enable({ apis: ['Date'], now });
    const statSync = fs.statSync;
    t.mock.method(fs, 'statSync', (file, ...args) => {
      const stat = statSync(file, ...args);
      if (file === path.join(root, 'write.md') && stat) {
        stat.mtimeMs = stat.birthtimeMs = now + 995;
      } else if (file === path.join(root, 'write-order.md') && stat) {
        // A filesystem can stamp a new write using the preceding kernel clock tick.
        stat.mtimeMs = stat.birthtimeMs = now + 1995;
      } else if (file === path.join(root, 'write-room.md') && stat) {
        stat.mtimeMs = stat.birthtimeMs = now + 3000;
      }
      return stat;
    });
    let walks = 0;
    const readdirSync = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (dir, ...args) => {
      if (dir === root) walks++;
      return readdirSync(dir, ...args);
    });
    await f.turn('read');
    await f.turn('qa-order', { workOrderId: 'wo_fixture' });
    await f.turn('qa-room', { isRoom: true });
    assert.equal(walks, 0);
    await f.turn('reference');
    await f.turn('reference-new', { workOrderId: 'wo_fixture' });
    await f.turn('explicit-att');
    assert.equal(walks, 0);
    assert.deepEqual(f.outputs, ['prior.md', 'linked.md']);
    const attDone = f.events.find(({ type, turnId }) => type === 'turn.done' && turnId === 'explicit-att');
    assert.deepEqual(attDone?.payload?.attachments, [{ attachmentId: 'att-1', filename: 'chart.png' }]);
    fs.utimesSync(path.join(root, 'linked.md'), new Date(0), new Date(0));

    // Ordinary 1:1 direct chat skips workspace walks even after write/unknown tools.
    t.mock.timers.tick(1000);
    await f.turn('write');
    await f.turn('unknown-direct');
    assert.equal(walks, 0, 'ordinary 1:1 direct chat must not walk the workspace');
    assert.deepEqual(f.outputs, ['prior.md', 'linked.md']);
    fs.utimesSync(path.join(root, 'write.md'), new Date(0), new Date(0));

    // Work orders and group rooms still scan after write tools and unmatched completions.
    t.mock.timers.tick(1000);
    await f.turn('write-order', { workOrderId: 'wo_fixture' });
    assert.equal(walks, 1);
    assert.deepEqual(f.outputs, ['prior.md', 'linked.md', 'write-order.md']);
    fs.utimesSync(path.join(root, 'write-order.md'), new Date(0), new Date(0));

    t.mock.timers.tick(1000);
    await f.turn('write-room', { isRoom: true });
    assert.equal(walks, 2);
    assert.deepEqual(f.outputs, ['prior.md', 'linked.md', 'write-order.md', 'write-room.md']);

    t.mock.timers.tick(1000);
    await f.turn('unknown-order', { workOrderId: 'wo_fixture' });
    assert.equal(walks, 3, 'an unmatched completion in non-direct-chat still scans');
    assert.deepEqual(f.outputs, ['prior.md', 'linked.md', 'write-order.md', 'write-room.md']);
  });

  test(`${adapterType} suppresses synthetic pre-turn status row on ordinary 1:1 direct chat while preserving it for attachments and orchestrated turns`, async (t) => {
    const calls = [];
    const f = fixture(t, adapterType, async (ctx) => {
      calls.push({ turnId: ctx.turnId, directChat: ctx.directChat });
      return { text: 'ok' };
    });

    await f.turn('direct-plain');
    await f.turn('direct-with-att', { attachments: [{ filename: 'note.txt', contentBase64: Buffer.from('hi').toString('base64') }] });
    await f.turn('room-turn', { isRoom: true });
    await f.turn('sm-turn', { isSuperMaster: true });
    await f.turn('order-turn', { workOrderId: 'wo_1', foregroundInteractive: true }, { fromHub: true });

    const toolsFor = (id) => f.events.filter(({ type, turnId }) => type === 'turn.tool' && turnId === id).map(({ payload }) => payload.label);
    assert.deepEqual(toolsFor('direct-plain'), [], 'ordinary 1:1 direct chat emits zero synthetic pre-turn status rows');
    assert.equal(calls.find((c) => c.turnId === 'direct-plain')?.directChat, true);
    assert.ok(toolsFor('direct-with-att').some((l) => l.includes('正在下载 1 个附件')));
    assert.ok(toolsFor('room-turn').includes('宿主机已收到，正在准备执行…'));
    assert.ok(toolsFor('sm-turn').includes('宿主机已收到，正在准备执行…'));
    assert.ok(toolsFor('order-turn').includes('宿主机已收到，正在准备执行…'));
    for (const id of ['room-turn', 'sm-turn', 'order-turn']) {
      assert.equal(calls.find((c) => c.turnId === id)?.directChat, undefined);
    }
  });
}

test('only environment-scoped Copilot direct turns omit GitHub task context and repeated Azure config-path instructions', async (t) => {
  const subscriptionId = 'c28af34f-b915-4d81-9824-2cc32f595845';
  const tenantId = '1c2a498f-9f3f-4b14-bd9e-c4d8ec96d114';
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const calls = [];
    const f = fixture(t, adapterType, async (ctx) => { calls.push(ctx); return { text: 'reply' }; });
    const { configDir: githubConfigDir } = resolveGitHubProfile('work', { homeDir: f.root, create: true });
    const { configDir: azureConfigDir } = resolveAzureProfile('work', { homeDir: f.root, create: true });
    const payload = {
      githubContext: { repo: 'example-owner/project', profileId: 'work' },
      githubBindings: { 'example-owner/project': 'work' },
      azureContext: { profileId: 'work', subscriptionId, tenantId },
    };
    await f.turn('one', payload);
    await f.turn('two', payload);
    await f.turn('room', { ...payload, isRoom: true });
    await f.turn('sm', { ...payload, isSuperMaster: true, superMasterSystemPrompt: 'Stable system prompt' });
    await f.turn('isolated', { ...payload, executionMode: 'no_tools' });
    await f.turn('order', { ...payload, workOrderId: 'wo_fixture' });
    await f.turn('hidden', { ...payload, quietPolicy: { hidden: true } });
    assert.equal(calls.length, 7);
    for (const call of calls) {
      assert.equal(call.azureConfigDir, azureConfigDir);
      assert.equal(call.githubConfigDir, githubConfigDir);
      assert.match(call.prompt, new RegExp(`--subscription ${subscriptionId}`));
      assert.match(call.prompt, new RegExp(tenantId));
      if (adapterType === 'copilot-cli' && ['one', 'two', 'isolated', 'hidden'].includes(call.turnId)) {
        assert.doesNotMatch(call.prompt, /\[Host GitHub task context/);
        assert.doesNotMatch(call.prompt, /Verify gh api user/);
        assert.doesNotMatch(call.prompt, /on EACH (gh|Azure CLI)/);
      } else {
        assert.match(call.prompt, /\[Host GitHub task context/);
        assert.match(call.prompt, /Verify gh api user/);
        assert.match(call.prompt, /on EACH gh/);
        assert.match(call.prompt, /on EACH Azure CLI/);
      }
      assert.equal(call.systemPrompt, call.turnId === 'sm' ? 'Stable system prompt' : undefined);
      if (adapterType !== 'copilot-cli' || !['one', 'two'].includes(call.turnId)) assert.equal(call.onQuestion, undefined);
    }
  }
});

test('1:1 direct chat strips default GitHub task context on both adapters and skips inspectGitWorkspace when no bindings exist', async (t) => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const calls = [];
    const steered = [];
    let inspectCalls = 0;
    const f = fixture(t, adapterType, async (ctx) => { calls.push(ctx); return { text: 'reply' }; });
    f.bridge.inspectGitWorkspace = async () => {
      inspectCalls += 1;
      return { repo: 'example-owner/project', remoteHost: 'github.com' };
    };
    f.bridge.runner.steer = async (_queueKey, req) => { steered.push(req); return true; };

    // No bindings and no isolated profile dirs -> inspectGitWorkspace is never called on hot path.
    await f.turn('plain-direct', { prompt: 'hello world' });
    assert.equal(inspectCalls, 0);
    assert.equal(calls.at(-1).prompt, 'hello world');
    assert.equal(calls.at(-1).githubConfigDir, undefined);

    // Explicit default profile binding: 1:1 direct chat omits [Host GitHub task context] on both adapters,
    // while room / Super Master / work-order turns preserve it.
    const defaultPayload = {
      prompt: 'check status',
      githubContext: { repo: 'example-owner/project', profileId: 'default' },
      githubBindings: { 'example-owner/project': 'default' },
    };
    await f.turn('default-direct', defaultPayload);
    await f.turn('default-room', { ...defaultPayload, isRoom: true });
    await f.turn('default-sm', { ...defaultPayload, isSuperMaster: true });
    await f.turn('default-order', { ...defaultPayload, workOrderId: 'wo_default' });

    const byId = Object.fromEntries(calls.map((c) => [c.turnId, c]));
    assert.equal(byId['default-direct'].prompt, 'check status');
    assert.equal(byId['default-direct'].githubConfigDir, undefined);
    for (const id of ['default-room', 'default-sm', 'default-order']) {
      assert.match(byId[id].prompt, /\[Host GitHub task context/);
      assert.match(byId[id].prompt, /Default configuration is read-only/);
    }

    // Steer on 1:1 direct chat also omits [Host GitHub task context] for default profile.
    f.bridge.activeSessionTurns.set('session', {
      sessionId: 'session', turnId: 'active-1', workspaceDir: f.root, githubProfileId: 'default', azureProfileId: '',
    });
    await f.bridge.handleEnvelope({
      type: 'turn.start', sessionId: 'session', turnId: 'steer-default',
      payload: { ...defaultPayload, prompt: 'steer message', deliveryMode: 'steer', member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' } },
    });
    assert.equal(steered.at(-1)?.prompt, 'steer message');
    f.bridge.activeSessionTurns.delete('session');
  }
});

test('in-flight Steer stages image-only and text+attachment messages without cancelling the running turn (#823)', async (t) => {
  const steered = [];
  const f = fixture(t, 'copilot-cli', async () => ({ text: 'ok' }));
  f.bridge.runner.steer = async (_sid, opts) => { steered.push(opts); return true; };
  f.bridge.fetchImpl = async (url) => {
    if (String(url).includes('/api/files/att-1')) {
      return { ok: true, arrayBuffer: async () => Buffer.from('fake-png-bytes') };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };

  let cancelled = false;
  f.bridge.activeSessionTurns.set('session', {
    sessionId: 'session',
    turnId: 'active-1',
    workspaceDir: f.root,
    githubProfileId: '',
    azureProfileId: '',
    cancel() { cancelled = true; },
  });

  // 1) Image-only steer (empty prompt + 1 attachment) must steer in-flight and NOT cancel active turn.
  await f.bridge.handleEnvelope({
    type: 'turn.start',
    sessionId: 'session',
    turnId: 'steer-img-only',
    payload: {
      prompt: '',
      deliveryMode: 'steer',
      attachments: [{ attachmentId: 'att-1', filename: 'qr.png', mime: 'image/png', size: 14, url: '/api/files/att-1' }],
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });
  assert.equal(cancelled, false, 'image-only steer must not cancel the running turn');
  assert.equal(steered.length, 1);
  assert.match(steered[0].prompt, /qr\.png/);
  assert.match(steered[0].prompt, /请查看并处理以上上传的文件/);
  assert.equal(steered[0].attachments?.length, 1);
  assert.ok(fs.existsSync(steered[0].attachments[0].localPath), 'staged attachment file should exist on disk');

  // 2) Text + attachment steer preserves user text alongside staged attachment.
  await f.bridge.handleEnvelope({
    type: 'turn.start',
    sessionId: 'session',
    turnId: 'steer-text-img',
    payload: {
      prompt: '看看这张图',
      deliveryMode: 'steer',
      attachments: [{ attachmentId: 'att-1', filename: 'chart.png', mime: 'image/png', size: 14, url: '/api/files/att-1' }],
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });
  assert.equal(cancelled, false);
  assert.equal(steered.length, 2);
  assert.match(steered[1].prompt, /chart\.png/);
  assert.match(steered[1].prompt, /看看这张图/);
  assert.equal(steered[1].attachments?.length, 1);
  f.bridge.activeSessionTurns.delete('session');
});

test('ordinary 1:1 direct chat skips runawayGuard by default on both adapters while orchestrated turns and explicit budgets keep it', async (t) => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const seen = [];
    const f = fixture(t, adapterType, async (ctx) => {
      seen.push({ turnId: ctx.turnId, hasGuard: Boolean(ctx.runawayGuard), hasSubagentHook: Boolean(ctx.onSubagentEvent) });
      return { text: 'ok' };
    });

    await f.turn('direct-default');
    await f.turn('room-default', { isRoom: true });
    await f.turn('sm-default', { isSuperMaster: true });
    await f.turn('order-default', { workOrderId: 'wo_1' });

    const byId = Object.fromEntries(seen.map((item) => [item.turnId, item]));
    assert.equal(byId['direct-default'].hasGuard, false);
    assert.equal(byId['direct-default'].hasSubagentHook, true, `${adapterType} direct-default keeps passive onSubagentEvent for telemetry`);
    for (const id of ['room-default', 'sm-default', 'order-default']) {
      assert.equal(byId[id].hasGuard, true, `${adapterType} ${id} keeps runawayGuard`);
      assert.equal(byId[id].hasSubagentHook, true, `${adapterType} ${id} keeps onSubagentEvent`);
    }

    // Explicit runawayBudgets still enables runawayGuard on direct chat.
    f.bridge.runawayBudgets = { toolCallWarn: 50 };
    await f.turn('direct-explicit-budget');
    assert.equal(seen.at(-1).hasGuard, true);
  }
});

test('Copilot SDK direct-chat autopilot omits default maxContinues cap unless explicitly configured', async (t) => {
  const makeRunner = (extra = {}) => {
    const createdOpts = [];
    const runner = createCopilotRunner({
      engine: 'sdk',
      copilotBin: 'copilot',
      sessionMapPath: '',
      skillDirectories: [],
      ...extra,
      sdkLoader: async () => ({
        RuntimeConnection: { forSpawnedStdio() {} },
        CopilotClient: class {
          async start() {}
          async stop() {}
          async createSession(opts) {
            createdOpts.push(opts);
            let emit = () => {};
            return {
              sessionId: `sid-${createdOpts.length}`,
              on(cb) { emit = cb; return () => {}; },
              rpc: {
                mode: {
                  async get() { return { mode: 'interactive' }; },
                  async set() { return { status: 'ok', mode: 'autopilot' }; },
                },
              },
              async sendAndWait() {
                emit({ type: 'assistant.message', data: { content: 'done' } });
                emit({ type: 'session.idle', data: {} });
              },
              async abort() {},
            };
          }
        },
      }),
      logger: { warn() {}, info() {}, error() {} },
    });
    t.after(() => runner.stop());
    return { runner, createdOpts };
  };

  const baseCtx = {
    prompt: 'run autopilot',
    executionMode: 'autopilot',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta() {},
    onTool() {},
  };

  // Direct chat without explicit autopilotMaxContinues keeps native autopilot defaults.
  const implicit = makeRunner();
  await implicit.runner.runTurn({ ...baseCtx, sessionId: 'direct-ap-1', directChat: true });
  assert.equal(implicit.createdOpts[0].execution, undefined);

  // Non-direct chat without explicit autopilotMaxContinues still applies the default cap.
  await implicit.runner.runTurn({ ...baseCtx, sessionId: 'order-ap-1', directChat: false });
  assert.deepEqual(implicit.createdOpts[1].execution, {
    autopilot: { continuationEnabled: true, maxContinues: 5 },
  });

  // Explicit autopilotMaxContinues is honored even on direct chat.
  const explicit = makeRunner({ autopilotMaxContinues: 12 });
  await explicit.runner.runTurn({ ...baseCtx, sessionId: 'direct-ap-2', directChat: true });
  assert.deepEqual(explicit.createdOpts[0].execution, {
    autopilot: { continuationEnabled: true, maxContinues: 12 },
  });
});

