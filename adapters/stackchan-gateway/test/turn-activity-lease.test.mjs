import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_TURN_TIMEOUT_MS,
  DEFAULT_TURN_MAX_TIMEOUT_MS,
  DEFAULT_TURN_LEASE_EXTEND_MS,
  resolveTurnLeaseConfig,
  createTurnActivityLease,
  createHubClient,
} from '../src/hubClient.mjs';
import { runStreamingTurnReply } from '../src/streamingSpeaker.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';

test('resolveTurnLeaseConfig and loadConfigFromEnv apply 120s/240s/60s defaults and env overrides', () => {
  const def = resolveTurnLeaseConfig();
  assert.equal(def.baseTimeoutMs, DEFAULT_TURN_TIMEOUT_MS);
  assert.equal(def.maxTimeoutMs, DEFAULT_TURN_MAX_TIMEOUT_MS);
  assert.equal(def.leaseExtendMs, DEFAULT_TURN_LEASE_EXTEND_MS);

  // If turnMaxTimeoutMs < turnTimeoutMs, maxTimeoutMs is clamped up to baseTimeoutMs.
  const clamped = resolveTurnLeaseConfig({ turnTimeoutMs: 150_000, turnMaxTimeoutMs: 90_000, turnLeaseExtendMs: 45_000 });
  assert.equal(clamped.baseTimeoutMs, 150_000);
  assert.equal(clamped.maxTimeoutMs, 150_000);
  assert.equal(clamped.leaseExtendMs, 45_000);

  const envCfg = loadConfigFromEnv({
    STACKCHAN_TURN_TIMEOUT_MS: '90000',
    STACKCHAN_TURN_MAX_TIMEOUT_MS: '300000',
    STACKCHAN_TURN_LEASE_EXTEND_MS: '45000',
  });
  assert.equal(envCfg.baseTimeoutMs, 90_000);
  assert.equal(envCfg.maxTimeoutMs, 300_000);
  assert.equal(envCfg.leaseExtendMs, 45_000);
});

test('createTurnActivityLease extends on tool progress up to hard cap and distinguishes inactivity vs hard_cap', () => {
  let fakeNow = 1000;
  const lease = createTurnActivityLease({
    baseTimeoutMs: 120_000,
    maxTimeoutMs: 240_000,
    leaseExtendMs: 60_000,
    nowImpl: () => fakeNow,
  });

  // At t=100s, tool progress extends lease from 121_000 to 161_000.
  fakeNow += 100_000;
  const ext1 = lease.touch('tool');
  assert.equal(ext1.extended, true);
  assert.equal(ext1.extensions, 1);
  assert.equal(lease.remainingMs(), 60_000);

  // At t=150s (past original 120s), still alive; another tool event extends to 211_000.
  fakeNow += 50_000;
  assert.equal(lease.isExpired(), false);
  const ext2 = lease.touch('tool');
  assert.equal(ext2.extended, true);
  assert.equal(ext2.extensions, 2);
  assert.equal(lease.remainingMs(), 60_000);

  // At t=205s, tool event extends only up to hard cap 241_000 (not 266_000).
  fakeNow += 55_000;
  const ext3 = lease.touch('tool');
  assert.equal(ext3.extended, true);
  assert.equal(lease.remainingMs(), 35_000);

  // Reaching hard cap reports hard_cap timeoutReason.
  fakeNow += 35_000;
  assert.equal(lease.isExpired(), true);
  assert.equal(lease.getTimeoutReason(), 'hard_cap');

  // Separate lease with no activity expires with inactivity_lease.
  let idleNow = 5000;
  const idleLease = createTurnActivityLease({
    baseTimeoutMs: 120_000,
    maxTimeoutMs: 240_000,
    leaseExtendMs: 60_000,
    nowImpl: () => idleNow,
  });
  idleNow += 120_000;
  assert.equal(idleLease.isExpired(), true);
  assert.equal(idleLease.getTimeoutReason(), 'inactivity_lease');
});

test('waitForTurnReply extends past base timeout on activityLease.touch and completes', async () => {
  let completed = false;
  const hubClient = createHubClient({
    hubUrl: 'https://hub.example',
    hostToken: 'tok',
    pollIntervalMs: 15,
    turnTimeoutMs: 80,
    turnMaxTimeoutMs: 260,
    turnLeaseExtendMs: 90,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        messages: completed
          ? [{ role: 'assistant', turnId: 't_ext', status: 'completed', content: '查好了，结果正常。' }]
          : [],
      }),
    }),
  });

  const lease = hubClient.createTurnLease();
  const t1 = setTimeout(() => lease.touch('tool'), 45);
  const t2 = setTimeout(() => { completed = true; }, 115);
  try {
    const reply = await hubClient.waitForTurnReply('s_1', 't_ext', { activityLease: lease });
    assert.equal(reply.status, 'completed');
    assert.equal(reply.content, '查好了，结果正常。');
    assert.ok(lease.getSnapshot().extensions >= 1);
  } finally {
    clearTimeout(t1);
    clearTimeout(t2);
  }
});

test('waitForTurnReply stops at hard cap even with continuous activity and reports hard_cap', async () => {
  const hubClient = createHubClient({
    hubUrl: 'https://hub.example',
    hostToken: 'tok',
    pollIntervalMs: 15,
    turnTimeoutMs: 60,
    turnMaxTimeoutMs: 140,
    turnLeaseExtendMs: 60,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ messages: [] }),
    }),
  });

  const lease = hubClient.createTurnLease();
  const ticker = setInterval(() => lease.touch('tool'), 30);
  try {
    const reply = await hubClient.waitForTurnReply('s_1', 't_cap', { activityLease: lease });
    assert.equal(reply.status, 'timeout');
    assert.equal(reply.timeoutReason, 'hard_cap');
    assert.ok(reply.leaseExtensions >= 1);
  } finally {
    clearInterval(ticker);
  }
});

test('runStreamingTurnReply touches activityLease on tool and state events so slow tool turns succeed past base timeout', async () => {
  let completed = false;
  let capturedHandlers = null;
  const hubClient = createHubClient({
    hubUrl: 'https://hub.example',
    hostToken: 'tok',
    pollIntervalMs: 15,
    turnTimeoutMs: 80,
    turnMaxTimeoutMs: 260,
    turnLeaseExtendMs: 100,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        messages: completed
          ? [{ role: 'assistant', turnId: 't_stream_ext', status: 'completed', content: '多工具查询完成。' }]
          : [],
      }),
    }),
  });
  hubClient.subscribeTurnDeltas = async (_sid, _tid, handlers) => {
    capturedHandlers = handlers;
    return { close() {}, isConnected: () => false, getWakeSeq: () => 0, onWake: () => () => {} };
  };

  const spoken = [];
  const t1 = setTimeout(() => capturedHandlers?.onTool?.({ name: 'ask_host_readonly', label: '查询宿主机', phase: 'start', totalCount: 1 }), 40);
  const t2 = setTimeout(() => capturedHandlers?.onActivity?.({ type: 'turn.state', state: 'running' }), 90);
  const t3 = setTimeout(() => { completed = true; }, 130);
  try {
    const out = await runStreamingTurnReply({
      hubClient,
      sessionId: 's_1',
      turnId: 't_stream_ext',
      device: { id: 'sc-1', conn: { readyState: 'open', sendJson() {} } },
      stage: { updateSubtitle() {} },
      sessionRouter: { getActiveSession: () => ({ sessionId: 's_1' }) },
      speakToDevice: async (_dev, text) => { spoken.push(text); return { spokenSentences: 1, sentPackets: 1 }; },
      speechProvider: { configured: false },
      agentDispatchAt: Date.now(),
    });
    assert.equal(out.completed, true);
    assert.equal(out.spokenText, '多工具查询完成。');
    assert.deepEqual(spoken, ['多工具查询完成。']);
  } finally {
    clearTimeout(t1);
    clearTimeout(t2);
    clearTimeout(t3);
  }
});
