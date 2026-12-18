import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { createDeliveryLifecycleTracker } from '../../shared/deliveryLifecycle.mjs';

const SHA_A = 'a'.repeat(40);

test('DSH bridge: verify_task schema exposes severity, findings, in_progress, objectiveEvidence, eventId and delivery binding while keeping legacy calls clean', async () => {
  const calls = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'dsh-host',
    hostToken: 'tok',
    adapterType: 'dsh',
    runner: { runTurn: async () => ({ text: 'ok' }) },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  const tools = bridge.buildSuperMasterToolSpecs({
    sessionId: 's_sm',
    sourceMessageId: 'm_1',
    onTool() {},
  });
  const verifyTool = tools.find((t) => t.name === 'verify_task');
  assert.ok(verifyTool);
  assert.ok(verifyTool.parameters.properties.verdict.enum.includes('in_progress'));
  assert.ok(verifyTool.parameters.properties.severity);
  assert.ok(verifyTool.parameters.properties.findings);
  assert.ok(verifyTool.parameters.properties.objectiveEvidence);
  assert.ok(verifyTool.parameters.properties.headSha);
  assert.ok(verifyTool.parameters.properties.prNumber);
  assert.ok(verifyTool.parameters.properties.expectedCursor);

  await verifyTool.execute({
    workOrderId: 'wo_73',
    verdict: 'in_progress',
    evidence: `CI running on ${SHA_A}`,
    eventId: 'ev-dsh-1',
    objectiveEvidence: { headSha: SHA_A, runId: 'ci-73' },
    expectedCursor: 0,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.verdict, 'in_progress');
  assert.equal(calls[0].body.eventId, 'ev-dsh-1');
  assert.equal(calls[0].body.objectiveEvidence.headSha, SHA_A);
  assert.equal(calls[0].body.expectedCursor, 0);
});

test('verify_task declares and forwards both legacy and thread-reviewed ADO receipts', async (t) => {
  const { default: { validateAdoReview } } = await import('../../../api/src/lib/adoPremerge.js');
  const bridge = new WebAgentHubBridge({ hubUrl: 'https://hub.example', hostId: 'host', hostToken: 'test', runner: {} });
  const post = t.mock.method(bridge, '_hubApiRequest', async () => ({ ok: true, httpStatus: 200 }));
  const tool = bridge.buildSuperMasterToolSpecs({ sessionId: 's_sm' }).find(({ name }) => name === 'verify_task');
  const schema = tool.parameters.properties.adoReview;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.threadsReviewed, { type: 'boolean' });
  assert.deepEqual(schema.properties.unresolvedThreadCount, { type: 'integer', minimum: 0 });

  const binding = {
    provider: 'ado', repo: 'dev.azure.com/fabrikam/project/example', prNumber: 22, headSha: SHA_A,
    prUrl: 'https://dev.azure.com/fabrikam/project/_git/example/pullrequest/22', requiredChecks: ['Build'],
  };
  const legacy = {
    ...binding, status: 'active', isDraft: false, targetRef: 'refs/heads/main',
    targetSha: 'b'.repeat(40), mergeBaseSha: 'c'.repeat(40), diffReviewed: true, requiredPoliciesReviewed: true,
    checkRuns: [{ name: 'Build', id: 21, sourceSha: SHA_A, status: 'completed', conclusion: 'success' }],
  };
  for (const adoReview of [legacy, { ...legacy, threadsReviewed: true, unresolvedThreadCount: 0 }]) {
    assert.deepEqual(schema.required.filter((key) => !Object.hasOwn(adoReview, key)), []);
    assert.deepEqual(Object.keys(adoReview).filter((key) => !Object.hasOwn(schema.properties, key)), []);
    await tool.execute({ workOrderId: 'wo_ado', verdict: 'approve', evidence: 'Verified exact ADO PR.', adoReview });
    const body = post.mock.calls.at(-1).arguments[2];
    assert.deepEqual(body.adoReview, adoReview);
    assert.deepEqual(validateAdoReview(binding, body.adoReview, 'main'), adoReview);
  }
});

test('DSH adapter: generic tool_activity fails closed and authoritative failure lifecycle persists failed_or_timed_out', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-dsh-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const postedMessages = [];
  const binding = {
    workOrderId: 'wo_dsh_1',
    turnId: 't_dsh_1',
    repo: 'cloga/web-agent-hub',
    prNumber: 90,
    headSha: SHA_A,
  };

  // Generic DSH tool_activity fails closed
  const tracker = createDeliveryLifecycleTracker({ binding });
  const rejected = tracker.observe({
    kind: 'background_job',
    ref: 'call-1',
    status: 'in_progress',
    source: {
      adapter: 'dsh',
      channel: 'tool_activity',
      authoritative: false,
      deliveryBound: false,
      unsupportedReason: 'dsh_tool_activity_not_delivery_bound',
    },
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.fallback, 'fail_closed');
  assert.equal(rejected.reason, 'dsh_tool_activity_not_delivery_bound');

  // Authoritative failure lifecycle on DSH bridge propagates failed_or_timed_out
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'dsh-host',
    hostToken: 'tok',
    adapterType: 'dsh',
    workspacesMap: { owner: root },
    runTurnPreflightImpl: async () => ({ ok: true, githubTaskContext: null }),
    runner: {
      runTurn: async ({ onDeliveryLifecycle }) => {
        onDeliveryLifecycle({
          kind: 'ci',
          ref: 'ci-dsh-90',
          status: 'in_progress',
          eventId: 'ev-dsh-ci-start',
          source: { adapter: 'dsh', channel: 'ci_hook', authoritative: true, deliveryBound: true, authoritativeCiSource: true },
          binding,
        });
        onDeliveryLifecycle({
          kind: 'ci',
          ref: 'ci-dsh-90',
          status: 'failed',
          eventId: 'ev-dsh-ci-fail',
          error: 'Cloud CI check failed on headSha',
          source: { adapter: 'dsh', channel: 'ci_hook', authoritative: true, deliveryBound: true, authoritativeCiSource: true },
          binding,
        });
        return { text: 'CI finished with failure.' };
      },
    },
    fetchImpl: async (url, init) => {
      if (String(url).includes('/messages')) {
        postedMessages.push(JSON.parse(init.body));
      }
      return { ok: true, status: 201, json: async () => ({ ok: true }) };
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = () => {};

  await bridge._runTurn({
    v: '1.0',
    type: 'turn.start',
    sessionId: 's_dsh_exec',
    turnId: 't_dsh_1',
    hostId: 'dsh-host',
    payload: {
      prompt: 'Execute delivery.',
      workOrderId: 'wo_dsh_1',
      workOrderRoomId: 's_room',
      repo: 'cloga/web-agent-hub',
      prNumber: 90,
      headSha: SHA_A,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });
  await new Promise((r) => setTimeout(r, 30));

  const waitMsg = postedMessages.find((m) => m.deliveryState === 'in_flight');
  assert.ok(waitMsg);
  const failMsg = postedMessages.find((m) => m.deliveryState === 'failed_or_timed_out');
  assert.ok(failMsg, 'Authoritative failure lifecycle must persist failed_or_timed_out');
  assert.match(failMsg.error, /Cloud CI check failed/);
});
