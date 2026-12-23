import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildWorkflowResumePrompt,
  createWorkflowRunTracker,
  normalizeWorkflowLimits,
  parseWorkflowToolEvent,
  suggestRaisedLimit,
} from '../../shared/workflow.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { processCopilotJsonlEvent } from '../src/runner.mjs';

test('normalizeWorkflowLimits and suggestRaisedLimit validate and compute raised ceilings', () => {
  assert.deepEqual(
    normalizeWorkflowLimits({
      maxConcurrentSubagents: 4,
      maxTotalSubagents: '12',
      timeoutSeconds: 600,
      maxAiCredits: 15.5,
      ignored: 99,
    }),
    {
      maxConcurrentSubagents: 4,
      maxTotalSubagents: 12,
      timeoutSeconds: 600,
      maxAiCredits: 15.5,
    },
  );
  assert.deepEqual(
    normalizeWorkflowLimits({ maxConcurrentSubagents: 0, maxTotalSubagents: 1.5, timeoutSeconds: -5, maxAiCredits: null }),
    {},
  );
  assert.equal(suggestRaisedLimit('maxConcurrentSubagents', 4), 8);
  assert.equal(suggestRaisedLimit('maxTotalSubagents', 10), 20);
  assert.equal(suggestRaisedLimit('timeoutSeconds', 300), 600);
  assert.equal(suggestRaisedLimit('maxAiCredits', 10), 20);
  assert.equal(suggestRaisedLimit('unknownKey', 5), null);
});

test('parseWorkflowToolEvent tracks start, phase update, workflow_limit_reached, and completion', () => {
  assert.equal(parseWorkflowToolEvent({ toolName: 'view', phase: 'start', args: {} }), null);

  const authored = parseWorkflowToolEvent({
    toolName: 'dynamic_workflows_manage',
    phase: 'start',
    args: {
      operation: 'author',
      meta: {
        name: 'repo-audit',
        phases: [{ title: 'Scan', detail: 'Inspect files' }, { title: 'Verify' }],
        limits: { maxTotalSubagents: 10, maxAiCredits: 12 },
      },
    },
    sessionId: 's_wf1',
    projectId: 'proj_1',
    hostId: 'host_1',
  });
  assert.equal(authored.workflowName, 'repo-audit');
  assert.equal(authored.phases.length, 2);
  assert.deepEqual(authored.limits, { maxTotalSubagents: 10, maxAiCredits: 12 });

  const started = parseWorkflowToolEvent({
    toolName: 'run_dynamic_workflow',
    phase: 'finish',
    args: { name: 'repo-audit', limits: { maxTotalSubagents: 10 } },
    result: { runId: 'run_abc123', status: 'running', currentPhase: 'Scan' },
    sessionId: 's_wf1',
    projectId: 'proj_1',
    hostId: 'host_1',
    existingRun: authored,
  });
  assert.equal(started.runId, 'run_abc123');
  assert.equal(started.status, 'running');
  assert.equal(started.currentPhase, 'Scan');
  assert.equal(started.phases.length, 2);
  assert.equal(started.limitReached, null);

  const phaseUpdated = parseWorkflowToolEvent({
    toolName: 'dynamic_workflows_manage',
    phase: 'finish',
    args: { operation: 'inspect-run', runId: 'run_abc123' },
    result: { runId: 'run_abc123', status: 'running', currentPhase: 'Verify' },
    existingRun: started,
  });
  assert.equal(phaseUpdated.currentPhase, 'Verify');
  assert.equal(phaseUpdated.status, 'running');

  const limitHit = parseWorkflowToolEvent({
    toolName: 'dynamic_workflows_manage',
    phase: 'finish',
    args: { operation: 'inspect-run', runId: 'run_abc123' },
    result: {
      runId: 'run_abc123',
      status: 'failed',
      code: 'workflow_limit_reached',
      message: 'workflow_limit_reached: maxTotalSubagents (10) exceeded',
    },
    existingRun: phaseUpdated,
  });
  assert.equal(limitHit.status, 'limit_reached');
  assert.equal(limitHit.limitReached?.code, 'workflow_limit_reached');
  assert.equal(limitHit.limitReached?.limitKey, 'maxTotalSubagents');
  assert.equal(limitHit.limitReached?.currentValue, 10);
  assert.equal(limitHit.limitReached?.suggestedValue, 20);

  const completed = parseWorkflowToolEvent({
    toolName: 'dynamic_workflows_manage',
    phase: 'finish',
    args: { operation: 'inspect-run', runId: 'run_abc123' },
    result: { runId: 'run_abc123', status: 'completed', currentPhase: 'Verify' },
    existingRun: limitHit,
  });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.limitReached, null);
});

test('buildWorkflowResumePrompt builds deterministic run_dynamic_workflow resume instruction', () => {
  assert.throws(() => buildWorkflowResumePrompt({ runId: '' }), /runId is required/i);

  const prompt = buildWorkflowResumePrompt({
    runId: 'run_xyz789',
    limits: { maxTotalSubagents: 24, timeoutSeconds: 1200, invalid: -1 },
  });
  assert.match(prompt, /run_dynamic_workflow/);
  assert.match(prompt, /"resumeFromRunId":"run_xyz789"/);
  assert.match(prompt, /"maxTotalSubagents":24/);
  assert.match(prompt, /"timeoutSeconds":1200/);
  assert.doesNotMatch(prompt, /invalid/);
});

test('processCopilotJsonlEvent forwards workflow tool events to workflow tracker', () => {
  const updates = [];
  const tracker = createWorkflowRunTracker({
    sessionId: 's_jsonl',
    projectId: 'p_jsonl',
    hostId: 'h_jsonl',
    onWorkflowUpdate: (p) => updates.push(p),
  });
  const state = { fullText: '', streamedMsgIds: new Set(), errors: [] };
  const callbacks = {
    onDelta: () => {},
    onReset: () => {},
    onTool: () => {},
    onWorkflowEvent: (ev) => tracker.observe(ev),
  };

  processCopilotJsonlEvent({
    type: 'tool.execution_start',
    data: {
      toolCallId: 'tc_1',
      toolName: 'run_dynamic_workflow',
      arguments: { name: 'nightly-check', limits: { maxAiCredits: 5 } },
    },
  }, state, callbacks);

  processCopilotJsonlEvent({
    type: 'tool.execution_complete',
    data: {
      toolCallId: 'tc_1',
      toolName: 'run_dynamic_workflow',
      success: false,
      result: { content: 'workflow_limit_reached: maxAiCredits exceeded' },
    },
  }, state, callbacks);

  assert.equal(updates.length, 2);
  assert.equal(updates[0].status, 'running');
  assert.equal(updates[0].workflowName, 'nightly-check');
  assert.equal(updates[1].status, 'limit_reached');
  assert.equal(updates[1].limitReached?.limitKey, 'maxAiCredits');
  assert.equal(updates[1].limitReached?.suggestedValue, 15);
});

test('WebAgentHubBridge dispatches workflow.resume to runner.resumeWorkflow and syncs workflow projections', async () => {
  const published = [];
  const fetched = [];
  const resumeCalls = [];

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'host_copilot_1',
    hostToken: 'tok_secret',
    displayName: 'Copilot Host',
    adapterType: 'copilot',
    runner: {
      async runTurn() { return { text: 'ok' }; },
      async resumeWorkflow(opts) {
        resumeCalls.push(opts);
        await opts.onWorkflowUpdate({
          runId: opts.runId,
          projectId: opts.projectId,
          sessionId: opts.sessionId,
          status: 'resuming',
          limits: opts.limits,
          phases: [{ title: 'Phase 1' }],
        });
      },
    },
    fetchImpl: async (url, init) => {
      fetched.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    published.push({ sessionId, type, turnId, payload });
    return true;
  };

  await bridge.handleEnvelope({
    type: 'workflow.resume',
    sessionId: 's_wf_resume',
    payload: {
      runId: 'run_resume_42',
      projectId: 'proj_alpha',
      sessionId: 's_wf_resume',
      limits: { maxTotalSubagents: 30 },
    },
  }, { fromHub: true, serverFrame: true });

  assert.equal(resumeCalls.length, 1);
  assert.equal(resumeCalls[0].runId, 'run_resume_42');
  assert.equal(resumeCalls[0].projectId, 'proj_alpha');
  assert.deepEqual(resumeCalls[0].limits, { maxTotalSubagents: 30 });

  assert.equal(published.length, 1);
  assert.equal(published[0].type, 'workflow.run.update');
  assert.equal(published[0].sessionId, 's_wf_resume');
  assert.equal(published[0].payload.status, 'resuming');

  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url, 'https://hub.example.test/api/projects/proj_alpha/workflows/run_resume_42');
  assert.equal(fetched[0].init.method, 'POST');
  assert.equal(fetched[0].init.headers['X-Hub-Host-Token'], 'tok_secret');
  const body = JSON.parse(fetched[0].init.body);
  assert.equal(body.status, 'resuming');
  assert.equal(body.hostId, 'host_copilot_1');
});
