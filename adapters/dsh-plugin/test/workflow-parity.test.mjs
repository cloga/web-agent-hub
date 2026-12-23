import test from 'node:test';
import assert from 'node:assert/strict';

import { createCordisRunner } from '../src/runtime.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { WORKFLOW_UNSUPPORTED_RUNTIME } from '../../shared/workflow.mjs';

test('DSH runtime resumeWorkflow explicitly rejects with WORKFLOW_UNSUPPORTED_RUNTIME', async () => {
  const runner = createCordisRunner({ on: () => () => {} });
  assert.equal(typeof runner.resumeWorkflow, 'function');

  await assert.rejects(
    () => runner.resumeWorkflow({ runId: 'run_dsh_1', sessionId: 's_dsh_1', projectId: 'proj_1' }),
    (err) => {
      assert.equal(err.code, WORKFLOW_UNSUPPORTED_RUNTIME);
      assert.match(err.message, /DSH Desktop runtime does not natively expose Copilot dynamic workflows/i);
      return true;
    },
  );
});

test('WebAgentHubBridge handles DSH WORKFLOW_UNSUPPORTED_RUNTIME gracefully on workflow.resume', async () => {
  const published = [];
  const fetched = [];
  const warnings = [];
  const dshRunner = createCordisRunner({ on: () => () => {} });

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'host_dsh_1',
    hostToken: 'tok_dsh',
    displayName: 'DSH Host',
    adapterType: 'dsh',
    runner: dshRunner,
    fetchImpl: async (url, init) => {
      fetched.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    logger: {
      info() {},
      warn(...args) { warnings.push(args.join(' ')); },
      error() {},
    },
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    published.push({ sessionId, type, turnId, payload });
    return true;
  };

  await bridge.handleEnvelope({
    type: 'workflow.resume',
    sessionId: 's_dsh_2',
    payload: {
      runId: 'run_dsh_2',
      projectId: 'proj_dsh',
      sessionId: 's_dsh_2',
      limits: { timeoutSeconds: 900 },
    },
  }, { fromHub: true, serverFrame: true });

  assert.equal(published.length, 1);
  assert.equal(published[0].type, 'workflow.run.update');
  assert.equal(published[0].sessionId, 's_dsh_2');
  assert.equal(published[0].payload.status, 'failed');
  assert.equal(published[0].payload.errorCode, WORKFLOW_UNSUPPORTED_RUNTIME);
  assert.match(published[0].payload.error, /copilot-worker/i);

  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url, 'https://hub.example.test/api/projects/proj_dsh/workflows/run_dsh_2');
  const body = JSON.parse(fetched[0].init.body);
  assert.equal(body.status, 'failed');
  assert.equal(body.errorCode, WORKFLOW_UNSUPPORTED_RUNTIME);

  assert.ok(warnings.some((w) => w.includes(WORKFLOW_UNSUPPORTED_RUNTIME)));
});
