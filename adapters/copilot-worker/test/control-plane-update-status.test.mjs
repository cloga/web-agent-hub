import test from 'node:test';
import assert from 'node:assert/strict';
import { createCopilotHubBridge } from '../src/index.mjs';

test('Copilot control plane forwards only bounded supervisor update fields in the heartbeat', async () => {
  const status = {
    lastResult: 'skipped',
    lastError: 'dirty-worktree',
    lastCheckedAt: '2026-01-02T03:04:05.000Z',
    privateField: '/synthetic/workspace',
  };
  const payloads = [];
  const bridge = createCopilotHubBridge({
    NODE_ENV: 'test',
    WEB_AGENT_HUB_URL: 'https://hub.example.test',
    COPILOT_HUB_HOST_ID: 'worker',
    COPILOT_HUB_HOST_TOKEN: 'test-token',
    COPILOT_WORKER_SUPERVISOR_MODE: '1',
  }, {
    getUpdateStatus: () => status,
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/api/hosts/heartbeat')) payloads.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    getToolchains: null,
    getWorkspaceTree: () => [],
    getMcpServers: null,
    logger: { warn() {}, info() {}, error() {} },
  });
  const fields = async () => {
    await bridge.sendHeartbeat();
    return Object.fromEntries(Object.entries(payloads.at(-1).controlPlane)
      .filter(([key]) => key.startsWith('update') || key === 'privateField'));
  };
  assert.deepEqual(await fields(), {
    updateLastResult: 'skipped',
    updateLastError: 'dirty-worktree',
    updateLastCheckedAt: status.lastCheckedAt,
  });
  assert.equal(payloads.at(-1).updateStatus.lastCheckedAt, status.lastCheckedAt);
  status.lastResult = '';
  status.lastError = 'x'.repeat(300);
  status.lastCheckedAt = 'not-a-date';
  assert.deepEqual(await fields(), { updateLastError: 'x'.repeat(160) });
  for (const invalid of ['2026-02-30T12:00:00Z', '2026-02-28T24:00:00Z']) {
    status.lastCheckedAt = invalid;
    assert.equal((await fields()).updateLastCheckedAt, undefined);
    assert.equal(payloads.at(-1).updateStatus.lastCheckedAt, undefined);
  }
});
