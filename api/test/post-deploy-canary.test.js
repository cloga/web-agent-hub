'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/store');
const { observePostDeployCanary, readPostDeployCanary } = require('../src/lib/postDeployCanary');

const release = { sha: 'a'.repeat(40), versions: { dsh: '0.2.100', 'copilot-cli': '0.2.104' } };
const hosts = [
  { hostId: 'dsh', adapterType: 'dsh', version: '0.2.100', strategy: 'hub_unified_premerge' },
  { hostId: 'copilot', adapterType: 'copilot-cli', version: '0.2.104', strategy: 'hub_unified_premerge' },
];
const order = {
  roomId: 'sm', workOrderId: 'wo_first', createdBy: { memberId: 'owner' },
  dispatchedBySuperMasterSessionId: 'sm', createdAt: '2026-12-16T00:00:00.000Z',
  configSnapshot: { taskType: 'implementation', executionMode: 'autopilot', projectRepo: { repo: 'cloga/web-agent-hub' } },
  verificationStrategy: 'hub_unified_premerge', targetHostIds: ['dsh', 'copilot'],
};

test('real fallback on the first deployment handoff fails even with current host versions', async () => {
  const store = new MemoryStore();
  const observe = (workOrder, targetHosts = hosts) => observePostDeployCanary({ store, release, order: workOrder, targetHosts });
  await observe({ ...order, automationMeta: { kind: 'dreaming' } });
  await observe({ ...order, configSnapshot: { ...order.configSnapshot, executionMode: 'readonly' } });
  await observe(order, hosts.slice(0, 1));
  assert.equal(await readPostDeployCanary(store, release), null);
  await observe({ ...order, verificationStrategy: 'legacy_dual', verificationFallbackReason: 'premerge_repo_unconfigured' },
    hosts.map((host) => ({ ...host, strategy: undefined })));
  await observe({ ...order, workOrderId: 'wo_second' });
  const receipt = await readPostDeployCanary(store, release);
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.workOrderId, 'wo_first');
  assert.equal(receipt.releaseSha, release.sha);
  assert.equal(receipt.actualStrategy, 'legacy_dual');
  assert.equal(receipt.fallbackReason, 'premerge_repo_unconfigured');
  const anomalies = await store.listAnomalies();
  assert.equal(anomalies.length, 1);
  assert.match(anomalies[0].message, /POST_DEPLOY_CANARY_MISMATCH/);
  assert.equal(anomalies[0].memberId, 'owner');
  assert.doesNotMatch(JSON.stringify(anomalies), /premerge_repo_unconfigured/);
  assert.deepEqual(receipt.hosts.map((host) => [host.adapterType, host.expectedVersion, host.version]), [
    ['dsh', '0.2.100', '0.2.100'], ['copilot-cli', '0.2.104', '0.2.104'],
  ]);
});

test('each release gets a separate first receipt, and both adapters must match the stamped versions', async () => {
  const store = new MemoryStore();
  await observePostDeployCanary({ store, release, order, targetHosts: hosts });
  assert.equal((await readPostDeployCanary(store, release)).status, 'passed');
  const next = { ...release, sha: 'b'.repeat(40), versions: { ...release.versions, 'copilot-cli': '0.2.105' } };
  await Promise.all(['wo_a', 'wo_b'].map((workOrderId) =>
    observePostDeployCanary({ store, release: next, order: { ...order, workOrderId }, targetHosts: hosts })));
  const receipt = await readPostDeployCanary(store, next);
  assert.equal(receipt.status, 'failed');
  assert.ok(['wo_a', 'wo_b'].includes(receipt.workOrderId));
  assert.equal(receipt.hosts.find((host) => host.adapterType === 'copilot-cli').expectedVersion, '0.2.105');
  assert.equal((await readPostDeployCanary(store, release)).status, 'passed');
});
