import assert from 'node:assert/strict';
import test from 'node:test';
import { createCordisRunner } from '../src/runtime.mjs';

test('DSH runner honors isSuperMasterAsk + isBackgroundResearch as ephemeral readonly turn with quick_summary & diagnostics while blocking writes', async () => {
  const events = new Map();
  const on = (name, fn) => {
    const list = events.get(name) || [];
    list.push(fn);
    events.set(name, list);
    return () => { events.set(name, (events.get(name) || []).filter((f) => f !== fn)); };
  };
  const emit = (name, ...args) => { for (const fn of events.get(name) || []) fn(...args); };

  const inherited = ['view', 'glob', 'grep', 'github-mcp-server-get_file_contents', 'bash', 'edit', 'write_file'];
  const createdSessions = [];
  let disposedCount = 0;
  let captured = null;

  const ctx = {
    on,
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      get() { return undefined; },
      async create(opts) {
        createdSessions.push(opts.sessionId);
        const local = new Map();
        let allow;
        let guard;
        let idlePromise = Promise.resolve();
        const tools = {
          register(spec) { local.set(spec.name, spec); return () => local.delete(spec.name); },
          get(name) { return local.get(name); },
          getAll() {
            return [...inherited.filter((n) => !allow || allow.includes(n)), ...local.keys()].map((name) => ({ name }));
          },
          restrict(filter) { allow = filter.allow; return () => { allow = undefined; }; },
          guard(fn) { guard = fn; return () => { guard = undefined; }; },
        };
        await opts.setup?.({ tools });
        const agent = {
          id: opts.sessionId,
          session: { id: opts.sessionId },
          status: 'idle',
          tools,
          ctx: { tools },
          followup() {
            idlePromise = (async () => {
              captured = {
                localNames: [...local.keys()].sort(),
                visibleNames: tools.getAll(agent).map((s) => s.name).sort(),
                guardBash: guard({ name: 'bash', agent }) || '',
                guardEdit: guard({ name: 'edit', agent }) || '',
                guardView: guard({ name: 'view', agent }) || '',
                guardGithubRead: guard({ name: 'github-mcp-server-get_file_contents', agent }) || '',
                guardQuickSummary: guard({ name: 'get_quick_summary', agent }) || '',
                guardDiag: guard({ name: 'inspect_host_readonly', agent }) || '',
                diagExec: await local.get('inspect_host_readonly').execute({ action: 'host_resources' }),
                summaryExec: await local.get('get_quick_summary').execute({ preset: 'device_health' }),
              };
              emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'bg research complete' } } });
            })();
          },
          whenIdle() { return idlePromise; },
          cancel() {},
        };
        return { agent, dispose: async () => { disposedCount += 1; emit('agent/disposed', { agent }); } };
      },
    },
  };

  const runner = createCordisRunner(ctx);
  const deltas = [];
  await runner.runTurn({
    sessionId: 'dsh-vbr-1',
    turnId: 't_vbr_1',
    executionMode: 'autopilot', // Must be forced down to readonly by isSuperMasterAsk
    isSuperMasterAsk: true,
    isBackgroundResearch: true,
    allowReadonlyDiagnostics: true,
    prompt: 'Investigate intermittent reconnects.',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: process.cwd(),
    signal: new AbortController().signal,
    hubTools: [
      { name: 'inspect_host_readonly', description: 'diag', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true, kind: 'diag' }) },
      { name: 'get_quick_summary', description: 'summary', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true, kind: 'summary' }) },
      { name: 'write_file', description: 'bad write', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) },
    ],
    onDelta: (d) => deltas.push(d),
    onTool() {},
  });

  assert.deepEqual(deltas, ['bg research complete']);
  assert.equal(createdSessions.length, 1);
  assert.equal(disposedCount, 1, 'ephemeral background research agent must be disposed after turn');
  assert.deepEqual(captured.localNames, ['get_quick_summary', 'inspect_host_readonly']);
  assert.equal(captured.visibleNames.includes('view'), true);
  assert.equal(captured.visibleNames.includes('glob'), true);
  assert.equal(captured.visibleNames.includes('github-mcp-server-get_file_contents'), true);
  assert.equal(captured.visibleNames.includes('get_quick_summary'), true);
  assert.equal(captured.visibleNames.includes('inspect_host_readonly'), true);
  assert.equal(captured.visibleNames.includes('bash'), false);
  assert.equal(captured.visibleNames.includes('edit'), false);
  assert.equal(captured.visibleNames.includes('write_file'), false);

  assert.match(captured.guardBash, /Read-only policy denied/);
  assert.match(captured.guardEdit, /Read-only policy denied/);
  assert.equal(captured.guardView, '');
  assert.equal(captured.guardGithubRead, '');
  assert.equal(captured.guardQuickSummary, '');
  assert.equal(captured.guardDiag, '');
  assert.match(captured.diagExec, /"kind":"diag"/);
  assert.match(captured.summaryExec, /"kind":"summary"/);
});
