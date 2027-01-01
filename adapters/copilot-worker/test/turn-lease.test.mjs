import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import { createCopilotRunner } from '../src/runner.mjs';
import {
  DEFAULT_TOOL_STALL_TIMEOUT_MS,
  WORK_ORDER_TOOL_STALL_TIMEOUT_MS,
  DEFAULT_TOOL_STALL_HARD_CAP_MS,
  DEFAULT_TOOL_STALL_WARN_MS,
  startTurnLease,
} from '../src/turnLease.mjs';
import { createProcessTreeLivenessProbe, parsePsCpuTimeMs } from '../src/processLiveness.mjs';
import { createInteractiveWrap } from '../../shared/interactive-wrap.mjs';

const options = {
  copilotBin: 'copilot',
  sessionMapPath: '', skillDirectories: [],
  turnTimeoutMs: 100, maxTurnTimeoutMs: 300, leaseExtendMs: 100,
  activeGraceMs: 30, idleTimeoutMs: 60, softWrapUpMs: 50,
  isToolProcessActive: null,
};
const context = () => ({
  sessionId: 'lease-hub', prompt: 'work',
  member: { role: 'owner' }, workspaceDir: os.tmpdir(),
  onDelta() {}, onTool() {},
});

async function sdkTurn(t, overrides = {}, ctx = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  let complete;
  let permission;
  let question;
  let preToolUse;
  const sends = [];
  const logs = [];
  let maxWait;
  let aborts = 0;
  let unsubscribed = false;
  const session = {
    sessionId: 'sdk-recover',
    on(cb) { this.emit = cb; return () => { unsubscribed = true; }; },
    send(payload) { sends.push(payload); return Promise.resolve(); },
    sendAndWait(_payload, timeout) {
      maxWait = timeout;
      ready();
      return new Promise((resolve) => { complete = resolve; });
    },
    async abort() { aborts++; },
  };
  const runner = createCopilotRunner({
    ...options, ...overrides, engine: 'sdk',
    logger: { warn() {}, info(...args) { logs.push(args); } },
    sdkLoader: async () => ({
      CopilotClient: class {
        async start() {}
        async stop() {}
        async createSession(opts) {
          permission = opts.onPermissionRequest;
          question = opts.onUserInputRequest;
          preToolUse = opts.hooks?.onPreToolUse;
          return session;
        }
      },
    }),
  });
  const result = runner.runTurn({ ...context(), ...ctx }).then(
    (value) => ({ value }), (error) => ({ error }),
  );
  await started;
  return {
    session, sends, logs, result,
    complete: () => complete(),
    permission: (req) => permission(req),
    question,
    preToolUse: (req) => preToolUse(req),
    get maxWait() { return maxWait; },
    get aborts() { return aborts; },
    get unsubscribed() { return unsubscribed; },
    async tick(ms) { t.mock.timers.tick(ms); await nextTurn(); },
    activity(text = '') {
      session.emit({ type: 'assistant.message_delta', data: { deltaContent: text } });
    },
  };
}

test('SDK ask_user pauses idle reaping and restores the idle deadline after the reply', async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const request = { question: 'Choose a format', choices: ['PDF'], allowFreeform: false };
  const run = await sdkTurn(t, { softWrapUpMs: 0 }, {
    onQuestion(req) {
      assert.deepEqual(req, request);
      return promise;
    },
  });
  assert.equal(typeof run.question, 'function');
  const response = run.question(request);
  await run.tick(80);
  assert.equal(run.aborts, 0);
  resolve({ answer: 'PDF', wasFreeform: false });
  assert.deepEqual(await response, { answer: 'PDF', wasFreeform: false });
  await run.tick(20);
  assert.equal(run.aborts, 0);
  await run.tick(60);
  assert.equal((await run.result).error?.code, 'TURN_IDLE_TIMEOUT');
});

test('SDK ask_user cannot extend the hard turn limit', async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const run = await sdkTurn(t, { softWrapUpMs: 0 }, { onQuestion: () => promise });
  const answer = run.question({ question: 'Still waiting?' });
  await run.tick(100);
  await run.tick(100);
  assert.equal(run.aborts, 0);
  await run.tick(100);
  assert.equal((await run.result).error?.code, 'TURN_MAX_TIMEOUT');
  resolve({ answer: 'yes', wasFreeform: true });
  await answer;
});

for (const policy of [{ automatedTurn: true, executionMode: 'readonly' }, { executionMode: 'no_tools' }]) {
  test(`SDK never binds ask_user for ${policy.automatedTurn ? 'unattended' : 'no-tools'} turns`, async (t) => {
    const run = await sdkTurn(t, {}, { ...policy, onQuestion: () => assert.fail('Unexpected human wait') });
    assert.equal(run.question, undefined);
    assert.equal(run.preToolUse({ toolName: 'ask_user' }).permissionDecision, 'deny');
    run.complete();
    assert.ok((await run.result).value);
  });
}

test('SDK activity renews the base lease and uses the maximum SDK wait', async (t) => {
  const run = await sdkTurn(t, { idleTimeoutMs: 0 });
  await run.tick(80);
  run.activity('phase one');
  await run.tick(30);
  assert.equal(run.maxWait, 300);
  assert.equal(run.logs.length, 1);
  run.complete();
  assert.equal((await run.result).value.text, 'phase one');
  assert.equal(run.aborts, 0);
  await run.tick(1000);
  assert.equal(run.sends.length, 1);
  assert.equal(run.unsubscribed, true);
});

test('SDK default does not send a soft wrap-up after 30 minutes of active work', async (t) => {
  const previous = process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS;
  delete process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS;
  t.after(() => {
    if (previous !== undefined) process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS = previous;
  });
  const run = await sdkTurn(t, {
    turnTimeoutMs: 2_400_000, maxTurnTimeoutMs: 3_600_000,
    idleTimeoutMs: undefined, softWrapUpMs: undefined,
  });
  for (let i = 0; i < 6; i++) {
    await run.tick(5 * 60_000);
    run.activity(`phase ${i} `);
  }
  await run.tick(1);
  run.activity('still working');
  run.complete();
  assert.match((await run.result).value?.text, /still working$/);
  assert.equal(run.aborts, 0);
  assert.deepEqual(run.sends, []);
});

test('SDK direct chat survives hours of streaming and silent tooling with the watchdog explicitly off', async (t) => {
  const previous = process.env.COPILOT_TURN_TIMEOUT_MS;
  const previousMax = process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS;
  const previousToolStall = process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS;
  delete process.env.COPILOT_TURN_TIMEOUT_MS;
  delete process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS;
  process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.COPILOT_TURN_TIMEOUT_MS;
    else process.env.COPILOT_TURN_TIMEOUT_MS = previous;
    if (previousMax === undefined) delete process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS;
    else process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS = previousMax;
    if (previousToolStall === undefined) delete process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS;
    else process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS = previousToolStall;
  });
  const run = await sdkTurn(t, {
    turnTimeoutMs: undefined, maxTurnTimeoutMs: undefined, idleTimeoutMs: undefined, softWrapUpMs: 0,
  });
  assert.equal(run.maxWait, Infinity);
  for (let i = 0; i < 50; i++) {
    await run.tick(2 * 60_000);
    run.activity(`phase ${i} `);
  }
  assert.equal(run.aborts, 0);
  run.session.emit({ type: 'tool.execution_start', data: { toolCallId: 'build', toolName: 'shell' } });
  for (let i = 0; i < 145; i++) await run.tick(5 * 60_000);
  assert.equal(run.aborts, 0);
  run.session.emit({ type: 'tool.execution_complete', data: { toolCallId: 'build', success: true } });
  run.activity('build finished');
  run.complete();
  assert.match((await run.result).value.text, /build finished/);
});

test('unbounded SDK turn aborts on stall once its tool finishes', async (t) => {
  const run = await sdkTurn(t, { maxTurnTimeoutMs: 0, softWrapUpMs: 0 });
  run.session.emit({ type: 'tool.execution_start', data: { toolCallId: 'build', toolName: 'shell' } });
  await run.tick(120);
  assert.equal(run.aborts, 0);
  run.session.emit({ type: 'tool.execution_complete', data: { toolCallId: 'build', success: true } });
  await run.tick(60);
  assert.equal((await run.result).error.code, 'TURN_IDLE_TIMEOUT');
  assert.equal(run.aborts, 1);
});

test('SDK restart proof installs a tool admission gate and denies calls after abort', async (t) => {
  const controller = new AbortController();
  const evidence = [];
  const run = await sdkTurn(t, { softWrapUpMs: 0 }, {
    signal: controller.signal, restartReplayEligible: true,
    onRuntimeTurnStart: (state) => evidence.push(state.hasToolAdmissionGate),
    onToolInvocation: () => evidence.push('tainted'),
  });
  assert.deepEqual(evidence, [true]);
  assert.equal(await run.preToolUse({ toolName: 'shell' }), undefined);
  assert.deepEqual(evidence, [true, 'tainted']);
  controller.abort();
  assert.equal((await run.preToolUse({ toolName: 'shell' })).permissionDecision, 'deny');
  assert.deepEqual(evidence, [true, 'tainted']);
  assert.match((await run.result).error.message, /取消/);
});

for (const timeoutMs of [60000, 7200000]) {
  test(`SDK accepts COPILOT_TURN_TIMEOUT_MS=${timeoutMs} and enforces a finite hard cap`, async (t) => {
    const previous = process.env.COPILOT_TURN_TIMEOUT_MS;
    process.env.COPILOT_TURN_TIMEOUT_MS = String(timeoutMs);
    t.after(() => {
      if (previous === undefined) delete process.env.COPILOT_TURN_TIMEOUT_MS;
      else process.env.COPILOT_TURN_TIMEOUT_MS = previous;
    });
    const run = await sdkTurn(t, {
      turnTimeoutMs: undefined, maxTurnTimeoutMs: timeoutMs, idleTimeoutMs: 0, softWrapUpMs: 0,
    });
    assert.equal(run.maxWait, timeoutMs);
    await run.tick(timeoutMs - 1);
    run.activity('final checkpoint');
    assert.equal(run.aborts, 0);
    await run.tick(1);
    const { error } = await run.result;
    assert.equal(error.code, 'TURN_MAX_TIMEOUT');
    assert.match(error.message, new RegExp(`${timeoutMs / 1000}s`));
    assert.equal(error.partialText, 'final checkpoint');
  });
}

test('runner rejects invalid environment turn budgets instead of disabling the fuse', (t) => {
  const previous = process.env.COPILOT_TURN_TIMEOUT_MS;
  t.after(() => {
    if (previous === undefined) delete process.env.COPILOT_TURN_TIMEOUT_MS;
    else process.env.COPILOT_TURN_TIMEOUT_MS = previous;
  });
  for (const value of ['', 'NaN', 'Infinity', '-1', '0', '59999', '7200001']) {
    process.env.COPILOT_TURN_TIMEOUT_MS = value;
    assert.throws(() => createCopilotRunner({ ...options, turnTimeoutMs: undefined }), /COPILOT_TURN_TIMEOUT_MS/);
  }
});

test('SDK sends one immediate soft wrap-up when explicitly enabled; failed steer does not fail the turn', async (t) => {
  const previous = process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS;
  t.after(() => {
    if (previous === undefined) delete process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS;
    else process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS = previous;
  });
  process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS = '50';
  const run = await sdkTurn(t, { idleTimeoutMs: 0, softWrapUpMs: undefined });
  run.session.send = (payload) => { run.sends.push(payload); throw new Error('steer unavailable'); };
  await run.tick(50);
  assert.equal(run.sends.length, 1);
  assert.equal(run.sends[0].mode, 'immediate');
  assert.match(run.sends[0].prompt, /提交|推送/);
  await run.tick(30);
  run.activity('done');
  await run.tick(20);
  await run.tick(20);
  run.complete();
  assert.equal((await run.result).value.text, 'done');
  assert.equal(run.sends.length, 1);
});

test('SDK no-output idle timeout retains recoverable context', async (t) => {
  const run = await sdkTurn(t);
  await run.tick(60);
  const { error } = await run.result;
  assert.equal(error.code, 'TURN_IDLE_TIMEOUT');
  assert.equal(error.partialText, '');
  assert.equal(error.externalSessionId, 'sdk-recover');
  assert.equal(error.timedOut, true);
  assert.equal(run.aborts, 1);
});

test('SDK active turn hits the absolute maximum and retains its last progress', async (t) => {
  const run = await sdkTurn(t, { idleTimeoutMs: 0 });
  for (let i = 0; i < 3; i++) {
    await run.tick(80);
    run.activity(`phase ${i};`);
    await run.tick(20);
  }
  const { error } = await run.result;
  assert.equal(error.code, 'TURN_MAX_TIMEOUT');
  assert.equal(error.partialText, 'phase 0;phase 1;phase 2;');
  assert.equal(error.externalSessionId, 'sdk-recover');
  assert.equal(error.timedOut, true);
  assert.equal(run.aborts, 1);
});

test('SDK approvals pause idle timeout and renew leases but not the hard maximum', async (t) => {
  const run = await sdkTurn(t, {}, { onApproval: () => new Promise(() => {}) });
  void run.permission({ kind: 'shell' });
  await run.tick(100);
  assert.equal(run.aborts, 0);
  await run.tick(100);
  assert.equal(run.aborts, 0);
  await run.tick(100);
  assert.equal((await run.result).error.code, 'TURN_MAX_TIMEOUT');
});

test('SDK cancellation keeps partial progress and session without marking a timeout', async (t) => {
  const controller = new AbortController();
  const run = await sdkTurn(t, {}, { signal: controller.signal });
  run.activity('checkpoint');
  controller.abort();
  const { error } = await run.result;
  assert.equal(error.partialText, 'checkpoint');
  assert.equal(error.externalSessionId, 'sdk-recover');
  assert.notEqual(error.timedOut, true);
});

test('SDK soft reminder can be disabled and cleans up on early completion', async (t) => {
  const run = await sdkTurn(t, { softWrapUpMs: 0 });
  run.complete();
  assert.ok((await run.result).value);
  await run.tick(1000);
  assert.equal(run.sends.length, 0);
  assert.equal(run.aborts, 0);
});

test('cancelling an SDK interactive turn just before its soft deadline clears the request', async (t) => {
  const controller = new AbortController();
  const requests = [];
  const interactiveWrap = createInteractiveWrap({
    turnId: 'interactive', signal: controller.signal, onRequest: (label) => requests.push(label),
  });
  const run = await sdkTurn(t, { turnTimeoutMs: 200000, maxTurnTimeoutMs: 300000, idleTimeoutMs: 0 }, {
    turnId: 'interactive', signal: controller.signal, interactiveWrap,
  });
  await run.tick(149999);
  assert.equal(requests.length, 0);
  assert.equal(run.sends.length, 0, 'interactive turns do not inherit the coding reminder');
  controller.abort();
  assert.ok((await run.result).error);
  await run.tick(1);
  assert.equal(requests.length, 0);
  assert.equal(run.sends.length, 0);
});

test('interactive pressure honors revisions and releases a single notice after an atomic operation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const wrap = createInteractiveWrap({
    turnId: 'live', signal: new AbortController().signal, onRequest: (label) => requests.push(label),
  });
  const work = Promise.withResolvers();
  const status = wrap.wrapTool({ name: 'get_task_status', execute: () => work.promise });
  wrap.start();
  const pending = status.execute();
  wrap.updateQueuePressure('live', { queuedTurns: 1, queueVersion: 1 });
  wrap.updateQueuePressure('live', { queuedTurns: 0, queueVersion: 2 });
  wrap.updateQueuePressure('live', { queuedTurns: 1, queueVersion: 1 });
  t.mock.timers.tick(75_000);
  wrap.updateQueuePressure('stale', { queuedTurns: 2, queueVersion: 99 });
  assert.equal(wrap.denyTool('view'), undefined);
  assert.equal(requests.length, 0);
  wrap.updateQueuePressure('live', { queuedTurns: 2, queueVersion: 3 });
  assert.equal(wrap.takeNotice(), undefined);
  assert.equal(requests.length, 1, 'status is immediate even while the model notice is deferred');
  const read = wrap.wrapTool({ name: 'get_global_directory', execute: () => ({ ok: true }) });
  assert.equal(wrap.denyTool('get_global_directory', true, {}), undefined);
  assert.deepEqual(await read.execute(), { ok: true });
  work.resolve({ ok: true });
  assert.match(await pending, /2 queued messages/);
  assert.equal(requests.length, 1);
  assert.equal(wrap.denyTool('view'), undefined, 'the queue nudge does not revoke tool access');
  wrap.updateQueuePressure('live', { queuedTurns: 3, queueVersion: 4 });
  assert.equal(wrap.takeNotice(), undefined);
  assert.equal(wrap.telemetry.queuePressure, 2);
  t.mock.timers.tick(75_000);
  assert.match(wrap.takeNotice(), /150 seconds/);
  assert.equal(requests.length, 2);
  wrap.stop();
});

test('confirmed unavailable read targets trip the circuit, not transient failures or different targets', async () => {
  const wrap = createInteractiveWrap({
    turnId: 'probe', signal: new AbortController().signal, onRequest() {},
  });
  const calls = [];
  const ask = wrap.wrapTool({ name: 'ask_agents', execute(args) {
    calls.push(args);
    const outcome = args.requiredMcp
      ? { status: 'mcp_unavailable', failureReason: 'mcp_inventory_unknown' }
      : { status: 'failed', preflightFailure: args.workspaceId ? 'workspace_unavailable' : 'readonly_unsupported' };
    return { ok: false, run: { results: [outcome] } };
  } });
  wrap.start();
  const input = { targets: ['a'], projectRepo: 'org/repo' };
  await ask.execute({ ...input, requiredMcp: 'unknown' });
  await ask.execute({ ...input, requiredMcp: 'unknown' });
  await ask.execute({ ...input, workspaceId: 'not-yet-reported' });
  await ask.execute({ ...input, workspaceId: 'not-yet-reported' });
  assert.match(await ask.execute(input), /unavailable.*verified/is);
  await assert.rejects(ask.execute({ ...input, question: 'Same path, new wording' }), /unavailable/i);
  assert.equal(wrap.telemetry.probeCircuitBroken, true);
  await ask.execute({ ...input, projectRepo: 'org/other' });
  assert.equal(calls.length, 6);
  wrap.stop();
});

test('ask probe circuit uses the API-normalized repository and only the first eight valid distinct targets', async (t) => {
  const wrap = createInteractiveWrap({
    turnId: 'probe-scope', signal: new AbortController().signal, onRequest() {},
  });
  t.after(() => wrap.stop());
  wrap.start();
  const targets = ['a'.repeat(64), 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const mcp = 'm'.repeat(64);
  const unavailable = { status: 'failed', preflightFailure: 'readonly_unsupported' };
  const ask = wrap.wrapTool({ name: 'ask_agents', execute({ targets: list }) {
    return list[0] === 'reachable'
      ? { ok: true, run: { results: [{ status: 'ok' }] } }
      : { ok: false, run: { results: [unavailable] } };
  } });
  const input = { targets, projectRepo: 'org/repo', requiredMcp: mcp, workspaceId: 'ws' };
  assert.match(await ask.execute(input), /confirmed unavailable/);
  const equivalent = {
    ...input, targets: ['', '!!!', '?b?', `${targets[0]}extra`, ...targets, 'reachable'],
    requiredMcp: ` ${mcp.toUpperCase()}ignored `,
  };
  await assert.rejects(ask.execute({ ...equivalent, projectRepo: { repo: ' https://www.github.com/ORG/Repo.git ' } }),
    /confirmed unavailable/);
  await assert.rejects(ask.execute({ ...equivalent, projectRepo: '/org/repo/' }), /confirmed unavailable/);
  assert.equal((await ask.execute({ ...input, targets: ['reachable', ...targets] })).ok, true);
});

test('disappearing pressure after grace suppresses stale model context', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const wrap = createInteractiveWrap({
    turnId: 'live', signal: new AbortController().signal, queueGraceMs: 60_000,
    onRequest: (label) => requests.push(label),
  });
  wrap.start();
  wrap.updateQueuePressure('live', { queuedTurns: 1, queueVersion: 1 });
  t.mock.timers.tick(60_000);
  wrap.updateQueuePressure('live', { queuedTurns: 0, queueVersion: 2 });
  assert.equal(wrap.denyTool('view'), undefined);
  assert.equal(wrap.takeNotice(), undefined);
  assert.equal(wrap.telemetry.queuePressure, 1);
  assert.equal(requests.length, 1);
  wrap.stop();
});

for (const persisted of [true, false]) {
  test(`soft wrap reports ${persisted ? 'a persisted' : 'an unconfirmed'} reuse receipt without retrying`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const wrap = createInteractiveWrap({ turnId: 'reuse', signal: new AbortController().signal, onRequest() {} });
    const seen = [];
    const register = wrap.wrapTool({
      name: 'manage_task_followup',
      async execute(args) {
        seen.push(args);
        if (args.action === 'get') return { ok: true };
        return { ok: true, receipt: { registered: true, persisted, followupId: 'fu_reuse', status: 'registered' } };
      },
    });
    wrap.start();
    t.mock.timers.tick(150000);
    const get = { action: 'get', workOrderId: 'existing' };
    assert.match(await register.execute(get), /150 seconds.*advisory/s);
    const args = { action: 'register', workOrderId: 'existing', nextGoal: 'Report the evidence' };
    await register.execute(args);
    assert.match(wrap.handoffStatus, persisted ? /回执：fu_reuse/ : /未确认持久交接回执/);
    assert.deepEqual(seen, [get, args]);
    wrap.stop();
  });
}

test('150-second advisory preserves reads and authorized concurrent handoffs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wrap = createInteractiveWrap({ turnId: 'final', signal: new AbortController().signal, onRequest() {} });
  t.after(wrap.stop);
  const pending = Promise.withResolvers();
  const seen = [];
  const dispatch = wrap.wrapTool({ name: 'dispatch_task', execute(args) {
    seen.push(args);
    return pending.promise;
  } });
  const poll = wrap.wrapTool({ name: 'get_task_status', execute: () => ({ ok: true }) });
  const followup = wrap.wrapTool({ name: 'manage_task_followup', execute: () => ({
    ok: true, receipt: { persisted: true, registered: true, status: 'registered', followupId: 'fu_final' },
  }) });
  wrap.start();
  t.mock.timers.tick(149_999);
  assert.equal(wrap.denyTool('view'), undefined);
  t.mock.timers.tick(1);
  for (const name of ['view', 'grep', 'glob', 'get_task_status', 'dispatch_task', 'stop_task']) {
    assert.equal(wrap.denyTool(name), undefined, name);
  }
  assert.match(wrap.takeNotice(), /150 seconds.*advisory/s);
  assert.equal(wrap.takeNotice(), undefined);
  const args = { targetHostId: 'worker', prompt: 'Implement the approved fix', explicitApproval: true };
  const second = { ...args, prompt: 'Implement another approved fix', idempotencyKey: 'approved-dispatch' };
  const registered = { action: 'register', workOrderId: 'wo_other', nextGoal: 'Report the evidence', replace: true };
  const submitted = dispatch.execute(args);
  const distinct = dispatch.execute(second);
  assert.deepEqual(await poll.execute(), { ok: true });
  await followup.execute(registered);
  assert.match(wrap.handoffStatus, /回执：fu_final/);
  pending.resolve({ ok: true, workOrder: { workOrderId: 'wo_final' } });
  for (const result of await Promise.all([submitted, distinct])) {
    assert.equal(result.workOrder.workOrderId, 'wo_final');
  }
  assert.deepEqual(seen, [args, second]);
});

for (const name of ['append_task', 'verify_task']) {
  test(`${name} forwards service receipts and policy rejections across the advisory threshold`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController();
    const wrap = createInteractiveWrap({ turnId: 'rejected', signal: controller.signal, onRequest() {} });
    t.after(wrap.stop);
    const args = { workOrderId: 'wo_final', ...(name === 'append_task'
      ? { content: 'Add the required test', idempotencyKey: 'approved-append' }
      : { verdict: 'verified', evidence: 'Test and commit evidence from the verifier' }) };
    const rejection = { ok: false, code: 'POLICY_DENIED', error: 'The service did not authorize this action.' };
    const receipt = { ok: true, workOrder: { workOrderId: 'wo_before' },
      ...(name === 'append_task' ? { append: { appendId: 'append_confirmed' } } : { verdict: 'verified' }) };
    const seen = [];
    const tool = wrap.wrapTool({ name, execute(input) {
      seen.push(input);
      return input.workOrderId === 'wo_before' ? receipt : rejection;
    } });
    wrap.start();
    t.mock.timers.tick(149_999);
    await tool.execute({ ...args, workOrderId: 'wo_before' });
    t.mock.timers.tick(1);
    assert.match(wrap.takeNotice(), /advisory/);
    assert.deepEqual(await tool.execute({ ...args, workOrderId: 'wo_before' }), receipt);
    assert.match(JSON.stringify(await tool.execute(args)), /POLICY_DENIED/);
    controller.abort();
    await assert.rejects(tool.execute({ ...args, workOrderId: 'wo_new' }), /no longer active/);
    assert.deepEqual(seen, [{ ...args, workOrderId: 'wo_before' }, { ...args, workOrderId: 'wo_before' }, args]);
    assert.equal(wrap.handoffStatus, '');
  });
}

test('probe circuit denies only the same probe, not authorized handoffs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const makeWrap = (turnId) => {
    const wrap = createInteractiveWrap({ turnId, signal: new AbortController().signal, onRequest() {} });
    t.after(wrap.stop);
    wrap.start();
    return wrap;
  };
  const args = { targetHostId: 'worker', prompt: 'Implement the approved fix' };
  const tripped = makeWrap('probe');
  tripped.observeNativeFailure('view', { path: 'example' }, 'UNKNOWN_TOOL');
  assert.match(tripped.denyTool('view', false, { path: 'example' }), /confirmed unavailable/);
  assert.equal(tripped.denyTool('view', false, { path: 'other' }), undefined);
  const dispatch = tripped.wrapTool({ name: 'dispatch_task', execute: () => ({
    ok: true, workOrder: { workOrderId: 'wo_confirmed' },
  }) });
  const register = tripped.wrapTool({ name: 'manage_task_followup', execute: () => ({
    ok: true, receipt: { persisted: true, registered: true, status: 'registered', followupId: 'fu_confirmed' },
  }) });
  const result = await dispatch.execute(args);
  assert.match(JSON.stringify(result), /wo_confirmed/);
  await register.execute({ action: 'register', workOrderId: 'wo_other', nextGoal: 'Review', replace: true });
  assert.match(tripped.handoffStatus, /回执：fu_confirmed/);
  const wrap = makeWrap('missing');
  t.mock.timers.tick(150_000);
  const missing = wrap.wrapTool({ name: 'dispatch_task', execute: () => ({ ok: true }) });
  await assert.rejects(missing.execute({ ...args, followup: { nextGoal: 'Review' } }), /Work-order receipt was not confirmed/);
  assert.match(wrap.handoffStatus, /未确认持久交接回执/);
});

test('deterministic handoff rejections do not leave a warning after a successful retry', async (t) => {
  for (const httpStatus of [400, 403, 404, 409, 422]) {
    const wrap = createInteractiveWrap({ turnId: 'rejection', signal: new AbortController().signal, onRequest() {} });
    t.after(wrap.stop);
    wrap.start({ advisories: false });
    const rejected = { ok: false, httpStatus };
    const confirmed = { ok: true, workOrder: {
      workOrderId: 'wo_retry', followupHook: { followupId: 'fu_retry', status: 'registered' },
    } };
    const dispatch = wrap.wrapTool({
      name: 'dispatch_task',
      execute: ({ explicitApproval }) => explicitApproval ? confirmed : rejected,
    });
    const args = { targetHostId: 'worker', prompt: 'Implement', followup: { nextGoal: 'Report' } };
    assert.equal(await dispatch.execute(args), rejected);
    assert.equal(wrap.handoffStatus, '', `HTTP ${httpStatus}`);
    assert.equal(wrap.telemetry.handoff, 'none');
    assert.equal(await dispatch.execute({ ...args, explicitApproval: true }), confirmed);
    wrap.stop();
    assert.equal(wrap.handoffStatus, '持久跟进已登记（回执：fu_retry）。');
    assert.equal(wrap.telemetry.handoff, 'registered');
  }
});

test('unresolved handoff failures still fail closed', async (t) => {
  const confirmedFields = { persisted: true, registered: true, status: 'registered' };
  for (const [label, outcome] of [
    ['transport timeout', { ok: false, httpStatus: 0 }],
    ['HTTP timeout', { ok: false, httpStatus: 408 }],
    ['HTTP 503', { ok: false, httpStatus: 503 }],
    ['missing ID', { ok: true, receipt: confirmedFields }],
    ['invalid ID', { ok: true, receipt: { ...confirmedFields, followupId: 'invalid id' } }],
    ['exception', new Error('transport threw')],
  ]) {
    const wrap = createInteractiveWrap({ turnId: 'unconfirmed', signal: new AbortController().signal, onRequest() {} });
    t.after(wrap.stop);
    wrap.start({ advisories: false });
    const register = wrap.wrapTool({
      name: 'manage_task_followup',
      execute() {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    });
    const sent = register.execute({ action: 'register', workOrderId: 'wo_retry', nextGoal: 'Report' });
    if (outcome instanceof Error) await assert.rejects(sent, outcome);
    else assert.equal(await sent, outcome);
    wrap.stop();
    assert.equal(wrap.handoffStatus, '未确认持久交接回执；不会自动重派或重试登记。', label);
    assert.equal(wrap.telemetry.handoff, 'unconfirmed', label);
  }
});

test('a verified retry clears only the unconfirmed handoff for the same target', async (t) => {
  const wrap = createInteractiveWrap({ turnId: 'retry', sessionId: 'room', signal: new AbortController().signal, onRequest() {} });
  t.after(wrap.stop);
  wrap.start({ advisories: false });
  const register = wrap.wrapTool({
    name: 'manage_task_followup',
    execute: ({ nextGoal, workOrderId }) => nextGoal === 'Retry'
      ? { ok: true, receipt: { persisted: true, registered: true, followupId: `fu_${workOrderId}`, status: 'registered' } }
      : { ok: false, httpStatus: nextGoal === 'Rejected' ? 403 : 503 },
  });
  const target = { action: 'register', workOrderId: 'first' };
  const other = { action: 'register', workOrderId: 'other' };
  await register.execute({ ...target, nextGoal: 'Unknown' });
  await register.execute({ ...target, nextGoal: 'Rejected' });
  assert.equal(wrap.telemetry.handoff, 'unconfirmed');
  await register.execute({ ...other, nextGoal: 'Unknown' });
  await register.execute({ ...target, roomId: 'room', nextGoal: 'Retry' });
  assert.equal(wrap.telemetry.handoff, 'partial');
  assert.match(wrap.handoffStatus, /未确认持久交接回执/);
  await register.execute({ ...other, nextGoal: 'Retry' });
  wrap.stop();
  assert.equal(wrap.handoffStatus, '持久跟进已登记（回执：fu_first、fu_other）。');
  assert.equal(wrap.telemetry.handoff, 'registered');
});

test('a dispatch with the same idempotency key can confirm a previously unconfirmed handoff', async (t) => {
  const wrap = createInteractiveWrap({ turnId: 'dispatch-retry', sessionId: 'room', signal: new AbortController().signal, onRequest() {} });
  t.after(wrap.stop);
  wrap.start({ advisories: false });
  const dispatch = wrap.wrapTool({
    name: 'dispatch_task',
    execute: ({ targetHostId, idempotencyKey }) => targetHostId === 'worker'
      ? { ok: true, workOrder: {
        workOrderId: `wo_${idempotencyKey}`, followupHook: { followupId: `fu_${idempotencyKey}`, status: 'registered' },
      } }
      : { ok: false, httpStatus: 503 },
  });
  const args = { prompt: 'Implement', idempotencyKey: 'same-order', followup: { nextGoal: 'Report' } };
  await dispatch.execute({ ...args, targetHostId: 'unreachable' });
  await dispatch.execute({ ...args, targetHostId: 'worker', idempotencyKey: 'different-order' });
  assert.equal(wrap.telemetry.handoff, 'partial');
  await dispatch.execute({ ...args, roomId: 'room', targetHostId: 'worker' });
  wrap.stop();
  assert.equal(wrap.handoffStatus, '持久跟进已登记（回执：fu_different-order、fu_same-order）。');
  assert.equal(wrap.telemetry.handoff, 'registered');
});

test('an overlapping dispatch receipt does not clear a failure observed after it started', async (t) => {
  const wrap = createInteractiveWrap({ turnId: 'dispatch-overlap', signal: new AbortController().signal, onRequest() {} });
  t.after(wrap.stop);
  wrap.start({ advisories: false });
  const pending = Promise.withResolvers();
  const confirmed = { ok: true, workOrder: {
    workOrderId: 'wo_overlap', followupHook: { followupId: 'fu_overlap', status: 'registered' },
  } };
  let calls = 0;
  const dispatch = wrap.wrapTool({
    name: 'dispatch_task',
    execute: () => [pending.promise, { ok: false, httpStatus: 503 }, confirmed][calls++],
  });
  const args = { targetHostId: 'worker', prompt: 'Implement', followup: { nextGoal: 'Report' } };
  const earlier = dispatch.execute(args);
  await dispatch.execute(args);
  pending.resolve(confirmed);
  await earlier;
  assert.equal(wrap.telemetry.handoff, 'partial');
  await dispatch.execute(args);
  assert.equal(wrap.telemetry.handoff, 'registered');
});

test('cancellation during a dispatch never confirms a late follow-up receipt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const wrap = createInteractiveWrap({ turnId: 'stopped', signal: controller.signal, onRequest() {} });
  const completion = Promise.withResolvers();
  const dispatch = wrap.wrapTool({ name: 'dispatch_task', execute: () => completion.promise });
  assert.match(wrap.denyTool('view'), /no longer active/);
  await assert.rejects(dispatch.execute(), /no longer active/);
  wrap.start();
  t.mock.timers.tick(150_000);
  const args = { targetHostId: 'worker', prompt: 'Implement', followup: { nextGoal: 'Report' } };
  const submitted = dispatch.execute(args);
  controller.abort();
  assert.match(wrap.denyTool('view'), /no longer active/);
  completion.resolve({ ok: true, workOrder: {
    workOrderId: 'wo_stopped', followupHook: { followupId: 'fu_late', status: 'registered' },
  } });
  await submitted;
  assert.match(wrap.handoffStatus, /未确认持久交接回执/);
  assert.doesNotMatch(wrap.handoffStatus, /fu_late/);
  await assert.rejects(dispatch.execute(args), /no longer active/);
});

test('concurrent follow-up replacements use canonical IDs and reactivate a verified receipt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wrap = createInteractiveWrap({
    turnId: 'ordered', sessionId: 'room', signal: new AbortController().signal, onRequest() {},
  });
  t.after(wrap.stop);
  const pending = Promise.withResolvers();
  const calls = [];
  const followup = wrap.wrapTool({
    name: 'manage_task_followup',
    async execute({ nextGoal }) {
      calls.push(nextGoal);
      if (calls.length === 1) await pending.promise;
      return { ok: true, receipt: { persisted: true, registered: true, status: 'registered', followupId: `fu_${nextGoal}` } };
    },
  });
  wrap.start();
  t.mock.timers.tick(150_000);
  const args = { action: 'register', workOrderId: 'wo_followup' };
  const first = followup.execute({ ...args, nextGoal: 'first' });
  const replacement = followup.execute({
    ...args, roomId: 'room!', workOrderId: 'wo_followup!', nextGoal: 'second', replace: true,
  });
  await nextTurn();
  pending.resolve();
  await Promise.all([first, replacement]);
  assert.deepEqual(calls, ['first', 'second']);
  assert.match(wrap.handoffStatus, /已替换（回执：fu_first）/);
  assert.match(wrap.handoffStatus, /已登记（回执：fu_second）/);
  await followup.execute({ ...args, nextGoal: 'first', replace: true });
  assert.match(wrap.handoffStatus, /已登记（回执：fu_first）/);
  assert.match(wrap.handoffStatus, /已替换（回执：fu_second）/);
  assert.equal(wrap.telemetry.handoff, 'registered');
});

test('soft wrap distinguishes cancelled, blocked and consumed receipts from another active handoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wrap = createInteractiveWrap({ turnId: 'cancel-receipt', signal: new AbortController().signal, onRequest() {} });
  const followup = wrap.wrapTool({
    name: 'manage_task_followup',
    async execute({ action, workOrderId }) {
      const followupId = `fu_${workOrderId}`;
      if (action === 'cancel') return { ok: true, followup: { followupId, status: 'cancelled' } };
      if (action === 'dispose') return { ok: true, followup: { followupId, status: 'blocked' } };
      return { ok: true, receipt: { registered: true, persisted: true, followupId, status: 'registered' } };
    },
  });
  wrap.start();
  for (const workOrderId of ['active', 'withdrawn', 'blocked', 'consumed']) {
    await followup.execute({ action: 'register', workOrderId, nextGoal: 'Report the evidence' });
  }
  await followup.execute({ action: 'cancel', workOrderId: 'withdrawn' });
  await followup.execute({ action: 'dispose', workOrderId: 'blocked', disposition: 'blocked' });
  const dispatch = wrap.wrapTool({
    name: 'dispatch_task',
    async execute() {
      return {
        ok: true, workOrder: { workOrderId: 'successor' },
        followupDisposition: { followupId: 'fu_consumed', status: 'disposed' },
      };
    },
  });
  await dispatch.execute({ followupOf: { workOrderId: 'consumed', followupId: 'fu_consumed' } });
  t.mock.timers.tick(150000);
  assert.match(wrap.handoffStatus, /已登记（回执：fu_active）/);
  assert.match(wrap.handoffStatus, /已取消（回执：fu_withdrawn）/);
  assert.doesNotMatch(wrap.handoffStatus, /已登记（回执：fu_withdrawn）/);
  assert.match(wrap.handoffStatus, /已阻塞（回执：fu_blocked）/);
  assert.doesNotMatch(wrap.handoffStatus, /已登记（回执：fu_blocked）/);
  assert.match(wrap.handoffStatus, /已处置（回执：fu_consumed）/);
  assert.doesNotMatch(wrap.handoffStatus, /已登记（回执：fu_consumed）/);
  wrap.stop();
});

test('stale follow-up read cannot overwrite a newer reactivated receipt, while a fresh read can', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wrap = createInteractiveWrap({
    turnId: 'stale-read', sessionId: 'room', signal: new AbortController().signal, onRequest() {},
  });
  t.after(wrap.stop);
  const staleReadGate = Promise.withResolvers();
  let getCalls = 0;
  const followup = wrap.wrapTool({
    name: 'manage_task_followup',
    async execute({ action, nextGoal }) {
      if (action === 'get') {
        getCalls++;
        if (getCalls === 1) await staleReadGate.promise;
        return { ok: true, followup: { followupId: 'fu_same', workOrderId: 'wo_1', status: 'cancelled' } };
      }
      if (action === 'cancel') return { ok: true, followup: { followupId: 'fu_same', workOrderId: 'wo_1', status: 'cancelled' } };
      return { ok: true, receipt: { persisted: true, registered: true, status: 'registered', followupId: 'fu_same', workOrderId: 'wo_1', nextGoal } };
    },
  });
  wrap.start();
  await followup.execute({ action: 'register', workOrderId: 'wo_1', nextGoal: 'initial' });
  await followup.execute({ action: 'cancel', workOrderId: 'wo_1' });
  assert.match(wrap.handoffStatus, /已取消（回执：fu_same）/);
  const staleRead = followup.execute({ action: 'get', workOrderId: 'wo_1!' });
  await followup.execute({ action: 'register', workOrderId: 'wo_1', nextGoal: 'reactivated', replace: true });
  assert.match(wrap.handoffStatus, /已登记（回执：fu_same）/);
  staleReadGate.resolve();
  await staleRead;
  assert.match(wrap.handoffStatus, /已登记（回执：fu_same）/, 'stale read must not overwrite newer registration');
  assert.equal(wrap.telemetry.handoff, 'registered');
  await followup.execute({ action: 'get', workOrderId: 'wo_1' });
  assert.match(wrap.handoffStatus, /已取消（回执：fu_same）/);
  assert.equal(wrap.telemetry.handoff, 'closed');
});

test('append_task and verify_task compare canonical workOrderId on receipts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wrap = createInteractiveWrap({
    turnId: 'canonical-wo-id', sessionId: 'room', signal: new AbortController().signal, onRequest() {},
  });
  t.after(wrap.stop);
  const append = wrap.wrapTool({
    name: 'append_task',
    execute: ({ workOrderId }) => ({
      ok: true,
      workOrder: { workOrderId: workOrderId.includes('999') ? 'wo_other' : 'wo_123' },
      append: { appendId: 'app_1' },
    }),
  });
  const verify = wrap.wrapTool({
    name: 'verify_task',
    execute: ({ workOrderId }) => ({
      ok: true,
      workOrder: { workOrderId: workOrderId.includes('999') ? 'wo_other' : 'wo_123' },
      verdict: 'verified',
    }),
  });
  wrap.start();
  const appendRes = await append.execute({ workOrderId: ' wo_123! ', content: 'Add check' });
  assert.equal(appendRes.ok, true);
  const verifyRes = await verify.execute({ workOrderId: ' wo_123! ', verdict: 'verified' });
  assert.equal(verifyRes.ok, true);
  await assert.rejects(
    append.execute({ workOrderId: 'wo_999', content: 'Mismatch' }),
    (err) => err?.code === 'WORK_ORDER_RECEIPT_UNCONFIRMED' && /not confirmed/.test(err.message),
  );
  await assert.rejects(
    verify.execute({ workOrderId: 'wo_999', verdict: 'verified' }),
    (err) => err?.code === 'WORK_ORDER_RECEIPT_UNCONFIRMED' && /not confirmed/.test(err.message),
  );
});

test('SDK honors an explicit environment maximum shorter than the base lease', async (t) => {
  const previousSoft = process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS;
  const previousMax = process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS;
  t.after(() => {
    if (previousSoft === undefined) delete process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS;
    else process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS = previousSoft;
    if (previousMax === undefined) delete process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS;
    else process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS = previousMax;
  });
  process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS = '0';
  process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS = '50';
  const run = await sdkTurn(t, { softWrapUpMs: undefined, maxTurnTimeoutMs: undefined, idleTimeoutMs: 0 }, {
    automatedTurn: true,
  });
  assert.equal(run.maxWait, 50);
  await run.tick(49);
  run.activity('checkpoint');
  assert.equal(run.aborts, 0);
  await run.tick(1);
  assert.equal((await run.result).error.code, 'TURN_MAX_TIMEOUT');
  assert.equal(run.sends.length, 0);
});

test('SDK execution failure retains context without marking timeout', async (t) => {
  const run = await sdkTurn(t);
  run.activity('progress before error');
  run.session.emit({ type: 'session.error', data: { message: 'provider failure' } });
  run.complete();
  const { error } = await run.result;
  assert.match(error.message, /provider failure/);
  assert.equal(error.partialText, 'progress before error');
  assert.equal(error.externalSessionId, 'sdk-recover');
  assert.notEqual(error.timedOut, true);
});

test('SDK reclaims a silent turn at the idle deadline, not at the base lease or hard cap', async (t) => {
  const run = await sdkTurn(t, { idleTimeoutMs: 150 });
  run.activity('old checkpoint');
  await run.tick(100);
  assert.equal(run.aborts, 0);
  await run.tick(50);
  const { error } = await run.result;
  assert.equal(error.code, 'TURN_IDLE_TIMEOUT');
  assert.equal(error.partialText, 'old checkpoint');
  assert.equal(run.logs.length, 0);
});

test('SDK keeps background shell tasks on toolStallTimeoutMs instead of idleTimeoutMs', async (t) => {
  const run = await sdkTurn(t, {
    turnTimeoutMs: 200, maxTurnTimeoutMs: 500, leaseExtendMs: 200,
    idleTimeoutMs: 80, toolStallTimeoutMs: 250, softWrapUpMs: 0,
  });
  run.session.emit({ type: 'tool.execution_start', data: { toolCallId: 'bg-ps', toolName: 'powershell' } });
  run.session.emit({ type: 'session.background_tasks_changed', data: {} });
  run.session.emit({ type: 'tool.execution_complete', data: { toolCallId: 'bg-ps', toolName: 'powershell', success: true } });
  run.activity('Waiting for background verification...');

  // Past idleTimeoutMs (80ms) with no foreground tool in flight, but background task is active.
  await run.tick(150);
  assert.equal(run.aborts, 0);

  // Completing before toolStallTimeoutMs (250ms) succeeds cleanly.
  run.activity(' done.');
  run.complete();
  const { value, error } = await run.result;
  assert.equal(error, undefined);
  assert.equal(value.text, 'Waiting for background verification... done.');
});

test('SDK still enforces toolStallTimeoutMs when a background task genuinely stalls', async (t) => {
  const run = await sdkTurn(t, {
    turnTimeoutMs: 400, maxTurnTimeoutMs: 800, leaseExtendMs: 200,
    idleTimeoutMs: 80, toolStallTimeoutMs: 200, softWrapUpMs: 0,
  });
  run.session.emit({ type: 'session.background_tasks_changed', data: {} });
  run.activity('Background task started');

  await run.tick(120);
  assert.equal(run.aborts, 0);

  await run.tick(100);
  const { error } = await run.result;
  assert.equal(error.code, 'TURN_TOOL_STALL_TIMEOUT');
  assert.equal(error.partialText, 'Background task started');
});

test('SDK rejected asynchronous soft steer is ignored', async (t) => {
  const run = await sdkTurn(t);
  run.session.send = () => Promise.reject(new Error('send failed'));
  await run.tick(50);
  run.complete();
  assert.ok((await run.result).value);
});

test('SDK pre-aborted turn does not send and retains the resumed session ID', async () => {
  const controller = new AbortController();
  controller.abort();
  let sends = 0;
  let unsubscribed = false;
  const runner = createCopilotRunner({
    ...options, engine: 'sdk',
    sdkLoader: async () => ({
      CopilotClient: class {
        async start() {}
        async stop() {}
        async createSession() {
          return {
            sessionId: 'pre-abort-session',
            on() { return () => { unsubscribed = true; }; },
            async abort() {},
            async sendAndWait() { sends++; },
          };
        }
      },
    }),
  });
  await assert.rejects(runner.runTurn({ ...context(), signal: controller.signal }), (err) => {
    assert.equal(err.externalSessionId, 'pre-abort-session');
    assert.equal(err.partialText, '');
    return true;
  });
  assert.equal(sends, 0);
  assert.equal(unsubscribed, true);
});

for (const failure of ['idle', 'max', 'cancel']) {
  test(`ACP resumed session preserves ${failure} interruption instead of creating a replacement`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => setImmediate(() => child.emit('close', null, 'SIGTERM'));
    let ready;
    const loading = new Promise((resolve) => { ready = resolve; });
    const methods = [];
    child.stdin.on('data', (chunk) => {
      const req = JSON.parse(String(chunk));
      methods.push(req.method);
      if (!req.id) return;
      if (req.method === 'session/load') { ready(); return; }
      if (req.method === 'initialize') {
        child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} })}\n`);
      }
    });
    const controller = new AbortController();
    const runner = createCopilotRunner({
      ...options, engine: 'acp', idleTimeoutMs: failure === 'idle' ? 60 : 0,
      maxTurnTimeoutMs: failure === 'max' ? 100 : options.maxTurnTimeoutMs,
      spawnImpl: () => child,
    });
    const result = runner.runTurn({
      ...context(), externalSessionId: 'resume-recover', signal: controller.signal,
    }).then(() => null, (err) => err);
    await Promise.race([loading, result.then((err) => { if (err) throw err; })]);
    if (failure === 'cancel') controller.abort();
    else t.mock.timers.tick(failure === 'idle' ? 60 : 100);
    await nextTurn();
    const error = await result;
    assert.equal(error.externalSessionId, 'resume-recover');
    assert.equal(error.partialText, '');
    if (failure !== 'cancel') {
      assert.equal(error.timedOut, true);
      assert.equal(error.code, failure === 'idle' ? 'TURN_IDLE_TIMEOUT' : 'TURN_MAX_TIMEOUT');
    }
    assert.equal(methods.includes('session/new'), false);
  });
}

for (const engine of ['acp', 'cli']) {
  test(`${engine} renews on activity and keeps progress on the hard maximum`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    let ready;
    const started = new Promise((resolve) => { ready = resolve; });
    child.stdin.on('data', (chunk) => {
      const req = JSON.parse(String(chunk));
      if (!req.id) return;
      if (req.method === 'session/prompt') { ready(); return; }
      child.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0', id: req.id, result: { sessionId: 'process-recover' },
      })}\n`);
    });
    const logs = [];
    const runner = createCopilotRunner({
      ...options, engine, idleTimeoutMs: 0,
      spawnImpl: () => { if (engine === 'cli') ready(); return child; },
      logger: { warn() {}, info(...args) { logs.push(args); } },
    });
    const result = runner.runTurn(context()).then(
      (value) => ({ value }), (error) => ({ error }),
    );
    await started;
    await nextTurn();
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(80);
      child.stdout.write(`${JSON.stringify(engine === 'cli'
        ? { type: 'assistant.message_delta', sessionId: 'process-recover', data: { deltaContent: 'progress;' } }
        : { method: 'session/update', params: { update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'progress;' },
        } } })}\n`);
      await nextTurn();
      t.mock.timers.tick(20);
      await nextTurn();
    }
    const { error } = await result;
    assert.equal(logs.length, 2);
    assert.equal(error.code, 'TURN_MAX_TIMEOUT');
    assert.equal(error.partialText, 'progress;progress;progress;');
    assert.equal(error.externalSessionId, 'process-recover');
    assert.equal(error.timedOut, true);
  });
}

test('createProcessTreeLivenessProbe detects CPU delta, child turnover, stagnation, and fails closed on errors', async () => {
  // Pair 1: active (+25); Pair 2: stagnant (0); Pair 3: child exited & new child running (lower absolute sum 10 -> 22)
  const samples = [100, 125, 125, 125, 10, 22];
  let idx = 0;
  let sleeps = 0;
  const probe = createProcessTreeLivenessProbe({
    rootPid: 12345,
    probeWindowMs: 10,
    sleep: async () => { sleeps += 1; },
    sampleCpuMs: async () => samples[idx++],
  });
  assert.equal(await probe(), true);
  assert.equal(await probe(), false);
  assert.equal(await probe(), true, 'fresh window must detect active child even after prior child exited');
  assert.equal(sleeps, 3);

  const throwingProbe = createProcessTreeLivenessProbe({
    rootPid: 12345,
    probeWindowMs: 0,
    sampleCpuMs: async () => { throw new Error('ps unavailable'); },
  });
  assert.equal(await throwingProbe(), false);

  const nullProbe = createProcessTreeLivenessProbe({
    rootPid: 12345,
    probeWindowMs: 0,
    sampleCpuMs: async () => null,
  });
  assert.equal(await nullProbe(), false);

  assert.equal(parsePsCpuTimeMs('01:02'), 62_000);
  assert.equal(parsePsCpuTimeMs('01:02:03'), 3_723_000);
  assert.equal(parsePsCpuTimeMs('2-01:00:00'), 176_400_000);
});

test('startTurnLease renews silent tool lease while process is active and enforces hard cap', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
  let timedOutErr = null;
  let active = true;
  let probeCalls = 0;
  const logs = [];
  const lastActivity = Date.now();
  const stop = startTurnLease({
    turnTimeoutMs: 200,
    maxTurnTimeoutMs: 2000,
    leaseExtendMs: 200,
    activeGraceMs: 50,
    idleTimeoutMs: 100,
    toolStallTimeoutMs: 200,
    toolStallHardCapMs: 500,
    toolStallWarnMs: 0,
    getLastActivity: () => lastActivity,
    isToolInFlight: () => true,
    isToolProcessActive: async () => { probeCalls += 1; return active; },
    onTimeout: (err) => { timedOutErr = err; },
    logger: { info: (...args) => logs.push(args.join(' ')) },
    label: 'Test',
  });
  t.after(stop);

  t.mock.timers.tick(200);
  await nextTurn();
  assert.equal(timedOutErr, null);
  assert.equal(probeCalls, 1);
  assert.ok(logs.some((line) => line.includes('silent tool process still active; extending stall lease')));

  t.mock.timers.tick(200);
  await nextTurn();
  assert.equal(timedOutErr, null);
  assert.equal(probeCalls, 2);

  // At 500ms total silent time, toolStallHardCapMs forces TURN_TOOL_STALL_TIMEOUT even though active === true.
  t.mock.timers.tick(100);
  await nextTurn();
  assert.equal(timedOutErr?.code, 'TURN_TOOL_STALL_TIMEOUT');
  assert.equal(probeCalls, 2);
});

test('startTurnLease trips TURN_TOOL_STALL_TIMEOUT when liveness probe returns false or throws', async (t) => {
  for (const probeImpl of [async () => false, async () => { throw new Error('boom'); }]) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
    let timedOutErr = null;
    const lastActivity = Date.now();
    const stop = startTurnLease({
      turnTimeoutMs: 400,
      maxTurnTimeoutMs: 1000,
      leaseExtendMs: 200,
      activeGraceMs: 50,
      idleTimeoutMs: 100,
      toolStallTimeoutMs: 200,
      toolStallHardCapMs: 600,
      toolStallWarnMs: 0,
      getLastActivity: () => lastActivity,
      isToolInFlight: () => true,
      isToolProcessActive: probeImpl,
      onTimeout: (err) => { timedOutErr = err; },
      logger: { info() {} },
      label: 'Test',
    });
    t.mock.timers.tick(200);
    await nextTurn();
    assert.equal(timedOutErr?.code, 'TURN_TOOL_STALL_TIMEOUT');
    stop();
    t.mock.timers.reset();
  }
});

test('startTurnLease does not kill turn if tool finishes, emits output, or enters approval mid-probe', async (t) => {
  for (const scenario of ['finished', 'resumed', 'approval']) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
    let timedOutErr = null;
    let lastActivity = Date.now();
    let tooling = true;
    let awaitingApproval = false;
    const deferred = Promise.withResolvers();
    const stop = startTurnLease({
      turnTimeoutMs: 200,
      maxTurnTimeoutMs: 1000,
      leaseExtendMs: 200,
      activeGraceMs: 50,
      idleTimeoutMs: 150,
      toolStallTimeoutMs: 200,
      toolStallHardCapMs: 600,
      toolStallWarnMs: 0,
      getLastActivity: () => lastActivity,
      isToolInFlight: () => tooling,
      isAwaitingApproval: () => awaitingApproval,
      isToolProcessActive: () => deferred.promise,
      onTimeout: (err) => { timedOutErr = err; },
      logger: { info() {} },
      label: 'Test',
    });
    // Expire initial lease at 200ms -> starts async probe with pendingLeaseReschedule = true
    t.mock.timers.tick(200);
    if (scenario === 'finished') {
      tooling = false;
      lastActivity = Date.now();
    } else if (scenario === 'resumed') {
      lastActivity = Date.now();
    } else if (scenario === 'approval') {
      awaitingApproval = true;
    }
    // Probe resolves false (e.g. child process exited cleanly or error)
    deferred.resolve(false);
    await nextTurn();
    assert.equal(timedOutErr, null, `${scenario}: healthy turn must not be killed when probe resolves false`);
    // Verify lease timer was rescheduled (maxDeadline at 1000ms still fires if turn runs past it)
    if (scenario === 'approval') {
      t.mock.timers.tick(800);
      await nextTurn();
      assert.equal(timedOutErr?.code, 'TURN_MAX_TIMEOUT', 'rescheduled leaseTimer must still enforce maxDeadline');
    }
    stop();
    t.mock.timers.reset();
  }
});

test('startTurnLease fires onToolStallWarning once per silent stretch and resets after activity', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
  let lastActivity = Date.now();
  const warnings = [];
  let timedOutErr = null;
  const stop = startTurnLease({
    turnTimeoutMs: 1000,
    maxTurnTimeoutMs: 2000,
    leaseExtendMs: 500,
    activeGraceMs: 50,
    idleTimeoutMs: 100,
    toolStallTimeoutMs: 300,
    toolStallHardCapMs: 600,
    toolStallWarnMs: 100,
    getLastActivity: () => lastActivity,
    isToolInFlight: () => true,
    onToolStallWarning: (info) => warnings.push(info),
    onTimeout: (err) => { timedOutErr = err; },
    logger: { info() {} },
    label: 'Test',
  });
  t.after(stop);

  t.mock.timers.tick(100);
  await nextTurn();
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].toolStallTimeoutMs, 300);

  // Staying silent does not re-fire the warning before timeout.
  t.mock.timers.tick(120);
  await nextTurn();
  assert.equal(warnings.length, 1);
  assert.equal(timedOutErr, null);

  // New activity resets the silent stretch so a second silent stretch fires a fresh warning.
  lastActivity = Date.now();
  t.mock.timers.tick(100);
  await nextTurn();
  assert.equal(warnings.length, 2);
  assert.equal(timedOutErr, null);
});

test('tiered toolStallTimeoutMs defaults: 45m interactive, 20m work-order, env overrides both', async (t) => {
  assert.equal(DEFAULT_TOOL_STALL_TIMEOUT_MS, 45 * 60_000);
  assert.equal(WORK_ORDER_TOOL_STALL_TIMEOUT_MS, 20 * 60_000);
  assert.equal(DEFAULT_TOOL_STALL_HARD_CAP_MS, 90 * 60_000);
  assert.equal(DEFAULT_TOOL_STALL_WARN_MS, 15 * 60_000);

  const prev = process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS;
  delete process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS;
  t.after(() => {
    if (prev === undefined) delete process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS;
    else process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS = prev;
  });

  // 1) Interactive turn survives 25m silent tool and times out at 45m.
  {
    const run = await sdkTurn(t, {
      turnTimeoutMs: 60 * 60_000, maxTurnTimeoutMs: 0, leaseExtendMs: 15 * 60_000,
      idleTimeoutMs: 10 * 60_000, softWrapUpMs: 0, toolStallTimeoutMs: undefined,
    });
    run.session.emit({ type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'powershell' } });
    await run.tick(25 * 60_000);
    assert.equal(run.aborts, 0);
    await run.tick(20 * 60_000);
    assert.equal((await run.result).error?.code, 'TURN_TOOL_STALL_TIMEOUT');
    t.mock.timers.reset();
  }

  // 2) Work-order turn times out at 20m.
  {
    const run = await sdkTurn(t, {
      turnTimeoutMs: 60 * 60_000, maxTurnTimeoutMs: 0, leaseExtendMs: 15 * 60_000,
      idleTimeoutMs: 10 * 60_000, softWrapUpMs: 0, toolStallTimeoutMs: undefined,
    }, { automatedTurn: true });
    run.session.emit({ type: 'tool.execution_start', data: { toolCallId: 't2', toolName: 'powershell' } });
    await run.tick(19 * 60_000);
    assert.equal(run.aborts, 0);
    await run.tick(1 * 60_000);
    assert.equal((await run.result).error?.code, 'TURN_TOOL_STALL_TIMEOUT');
    t.mock.timers.reset();
  }

  // 3) Explicit COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS overrides work-order default.
  process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS = String(5 * 60_000);
  {
    const run = await sdkTurn(t, {
      turnTimeoutMs: 60 * 60_000, maxTurnTimeoutMs: 0, leaseExtendMs: 15 * 60_000,
      idleTimeoutMs: 10 * 60_000, softWrapUpMs: 0, toolStallTimeoutMs: undefined,
    }, { automatedTurn: true });
    run.session.emit({ type: 'tool.execution_start', data: { toolCallId: 't3', toolName: 'powershell' } });
    await run.tick(5 * 60_000);
    assert.equal((await run.result).error?.code, 'TURN_TOOL_STALL_TIMEOUT');
  }
});
