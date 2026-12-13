import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAskClientPool } from '../src/ask-client-pool.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

function fixture(t, { phase = '', ...options } = {}) {
  const clients = [];
  const entered = Promise.withResolvers();
  const stall = (name) => {
    if (phase !== name) return;
    entered.resolve();
    return new Promise(() => {});
  };
  class Client {
    constructor(options) {
      this.options = options;
      this.sessions = [];
      this.disconnected = [];
      clients.push(this);
    }
    async start() {
      this.starts = (this.starts || 0) + 1;
      await stall('start');
    }
    async stop() { this.stopped = true; }
    async forceStop() { this.stopped = true; }
    async createSession(options) {
      if (this.broken) throw new Error('RPC connection closed');
      this.sessions.push(options);
      await stall('create');
      const sessionId = `sdk-${this.sessions.length}`;
      return {
        sessionId,
        abort: async () => { this.aborted = true; },
        disconnect: async () => { this.disconnected.push(sessionId); },
        sendAndWait: async () => stall('send'),
        rpc: { mcp: { listConfigured: async () => ({
          servers: [...Object.keys(options.mcpServers || {}), ...(this.ambient || [])].map((name) => ({ name, enabled: true })),
        }) } },
      };
    }
  }
  const runner = createCopilotRunner({
    copilotBin: 'copilot', engine: 'sdk', disableBuiltinMcps: false, sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: Client }),
    ...options,
  });
  t.after(() => runner.stop());
  let turn = 0;
  const ask = (overrides = {}) => runner.runTurn({
    isSuperMasterAsk: true, sessionId: `ask-${++turn}`, prompt: 'OK only',
    member: { memberId: 'owner', role: 'owner' }, onDelta() {}, ...overrides,
  });
  return { ask, clients, runner, entered: entered.promise };
}

test('ask reuses a CLI but disconnects each independent non-persistent restricted session', async (t) => {
  const { ask, clients, runner } = fixture(t);
  await ask();
  await ask({ executionMode: 'autopilot', hubTools: [{ name: 'dispatch_task' }] });
  assert.equal(clients.length, 1);
  const [client] = clients;
  assert.equal(client.starts, 1);
  assert.ok(client.options.cliArgs.includes('--disable-builtin-mcps'));
  assert.deepEqual(client.disconnected, ['sdk-1', 'sdk-2']);
  const opts = client.sessions[1];
  assert.equal(opts.reasoningEffort, 'low');
  assert.equal(opts.enableConfigDiscovery, false);
  assert.equal(opts.enableSessionStore, false);
  assert.deepEqual(opts.disabledMcpServers, ['github-mcp-server', 'githubiq']);
  assert.deepEqual(opts.mcpServers, {});
  assert.equal(opts.tools, undefined);
  assert.match((await opts.onPermissionRequest({ kind: 'write', toolName: 'edit' })).kind, /^denied/);
  assert.match((await opts.onPermissionRequest({ kind: 'custom-tool', toolName: 'dispatch_task' })).kind, /^denied/);
  await runner.stop();
  assert.equal(client.stopped, true);
});

test('ask scopes MCP loading, fails closed, and rekeys when the definition changes', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ask-mcp-test-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const configPath = path.join(configDir, 'mcp-config.json');
  const target = { type: 'http', url: 'https://workiq.invalid/mcp', tools: ['*'] };
  const writeConfig = () => fs.writeFileSync(configPath, JSON.stringify({
    mcpServers: { WorkIQ: target, unrelated: { type: 'local', command: 'not-run', tools: ['*'] } },
  }));
  writeConfig();
  const { ask, clients } = fixture(t, { configDir });
  await ask({ disableMcp: true });
  assert.deepEqual(clients[0].sessions[0].mcpServers, {});
  await assert.rejects(ask({ requiredMcp: 'missing' }), /one enabled server/);
  await ask({ requiredMcp: ' worKIQ ', reasoningEffort: 'medium' });
  await ask({ requiredMcp: 'workiq' });
  assert.equal(clients.length, 2);
  const scoped = clients[1].sessions[0];
  assert.notEqual(scoped.configDirectory, configDir);
  assert.equal(scoped.reasoningEffort, 'medium');
  assert.deepEqual(scoped.mcpServers, { WorkIQ: target });
  const read = { kind: 'mcp', serverName: 'WorkIQ', readOnly: true, toolName: 'list_meetings' };
  assert.equal((await scoped.onPermissionRequest(read)).kind, 'approve-once');
  for (const unsafe of [{ readOnly: false }, { serverName: 'other' }, { toolName: 'create_meeting' }, { managedApprovalRequired: true }]) {
    assert.match((await scoped.onPermissionRequest({ ...read, ...unsafe })).kind, /^denied/);
  }
  target.url = 'https://changed.invalid/mcp';
  writeConfig();
  await ask({ requiredMcp: 'workiq' });
  assert.equal(clients.length, 3);
  clients[2].ambient = ['unexpected'];
  await assert.rejects(ask({ requiredMcp: 'workiq' }), /outside the requested scope/);
  assert.equal(clients[2].stopped, true);
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ disabledMcpServers: ['WorkIQ'] }));
  await assert.rejects(ask({ requiredMcp: 'workiq' }), /one enabled server/);
});

test('ask pool isolates members and GitHub/Azure profile directories and repairs a stale connection', async (t) => {
  const { ask, clients } = fixture(t);
  const githubConfigDir = path.resolve('synthetic-gh-profile');
  const azureConfigDir = path.resolve('synthetic-az-profile');
  await ask({ githubConfigDir });
  await ask({ githubConfigDir, azureConfigDir });
  await ask({ githubConfigDir, azureConfigDir, member: { memberId: 'other', role: 'owner' } });
  assert.equal(clients.length, 3);
  await ask({ githubConfigDir, azureConfigDir });
  assert.equal(clients[1].sessions.length, 2);
  clients[1].broken = true;
  await ask({ githubConfigDir, azureConfigDir });
  assert.equal(clients[1].stopped, true);
  assert.equal(clients.length, 4);
  assert.equal(clients[3].sessions.length, 1);
});

test('ask pool does not equate explicit and inherited credential environments', async (t) => {
  const { ask, clients } = fixture(t);
  const previous = process.env.GH_CONFIG_DIR;
  const dir = path.resolve('synthetic-inherited-profile');
  process.env.GH_CONFIG_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.GH_CONFIG_DIR;
    else process.env.GH_CONFIG_DIR = previous;
  });
  await ask();
  await ask({ githubConfigDir: dir });
  await ask();
  assert.equal(clients.length, 2);
  assert.equal(clients[0].sessions.length, 2);
});

for (const phase of ['start', 'create', 'send']) {
  test(`ask abort during SDK ${phase} stops the client without waiting for the RPC`, async (t) => {
    const { ask, clients, entered } = fixture(t, { phase });
    const controller = new AbortController();
    const pending = ask({ signal: controller.signal });
    await entered;
    controller.abort(new Error('Super Master ask timed out'));
    await assert.rejects(pending, /Super Master ask timed out/);
    assert.equal(clients[0].stopped, true);
    assert.equal(fs.existsSync(clients[0].sessions[0]?.configDirectory || ''), false);
    if (phase === 'send') assert.equal(clients[0].aborted, true);
  });
}

test('pool caps concurrent processes, aborts queued leases, and expires idle clients', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const destroyed = [];
  const pool = createAskClientPool({ max: 2, idleMs: 100, destroy: (client) => destroyed.push(client) });
  const a = await pool.acquire('a', () => 'a');
  const b = await pool.acquire('b', () => 'b');
  const controller = new AbortController();
  const pending = pool.acquire('c', () => assert.fail('must not exceed capacity'), controller.signal);
  controller.abort(new Error('queued deadline'));
  await assert.rejects(pending, /queued deadline/);
  await a.release(true);
  const reborrow = await pool.acquire('a', () => assert.fail('expected existing client'));
  t.mock.timers.tick(100);
  assert.deepEqual(destroyed, []);
  await reborrow.release(true);
  t.mock.timers.tick(100);
  await Promise.resolve();
  assert.deepEqual(destroyed, ['a']);
  await pool.stop();
  assert.deepEqual(destroyed, ['a', 'b']);
  await b.release(true);
  await assert.rejects(pool.acquire('a', () => assert.fail('pool has stopped')), /has stopped/);
});

test('capacity eviction marks the client unavailable before another borrower can lease it', async () => {
  const retiring = Promise.withResolvers();
  const pool = createAskClientPool({ max: 1, destroy: (client) => client === 'old-a' ? retiring.promise : undefined });
  const first = await pool.acquire('a', () => 'old-a');
  await first.release(true);
  const replacement = pool.acquire('b', () => 'b').then(async (lease) => {
    assert.equal(lease.client, 'b');
    await lease.release(false);
  });
  let borrowed = false;
  const borrower = pool.acquire('a', () => 'new-a').then(async (lease) => {
    borrowed = true;
    assert.equal(lease.client, 'new-a');
    await lease.release(false);
  });
  await new Promise(setImmediate);
  assert.equal(borrowed, false);
  retiring.resolve();
  await Promise.all([replacement, borrower]);
  await pool.stop();
});
