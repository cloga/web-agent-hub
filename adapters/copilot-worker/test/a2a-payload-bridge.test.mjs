import assert from 'node:assert/strict';
import test from 'node:test';
import {
  A2A_DEFAULT_PAGE_BYTES,
  A2A_MAX_PAGE_BYTES,
  A2A_PROTOCOL_VERSION,
  buildReadA2aPayloadTool,
  extractA2aPayloadFields,
} from '../../shared/bridge/a2a-payload.mjs';
import { buildAskHostReadonlyTool } from '../../shared/bridge/host-readonly-ask.mjs';
import { buildReadHostActionResultTool, buildRunHostActionTool } from '../../shared/bridge/host-action.mjs';
import {
  buildHandoffToChiefTool,
  buildOrdinaryDirectChatTools,
  buildReadChiefHandoffResultTool,
} from '../../shared/bridge/chief-handoff.mjs';
import { superMasterMethods } from '../../shared/bridge/super-master.mjs';
import {
  SUPER_MASTER_HUB_ORCHESTRATION_TOOLS,
  isPermissionAllowedUnderLocalEditPolicy,
  isToolAllowedUnderLocalEditPolicy,
} from '../../shared/policy.mjs';
import { createInteractiveWrap } from '../../shared/interactive-wrap.mjs';

const SAMPLE_PAYLOAD_REF = {
  protocol: A2A_PROTOCOL_VERSION,
  sessionId: 's_owner_1',
  artifactId: 'a2a_1234567890abcdef',
  totalBytes: 42000,
  totalChars: 38000,
};

test('extractA2aPayloadFields extracts valid A2A metadata and ignores absent/null fields', () => {
  assert.deepEqual(extractA2aPayloadFields(null), {});
  assert.deepEqual(extractA2aPayloadFields({ truncated: false, totalChars: null, totalBytes: '', payloadRef: [] }), {});
  assert.deepEqual(
    extractA2aPayloadFields({
      truncated: true,
      totalChars: 38000,
      totalBytes: 42000,
      payloadRef: SAMPLE_PAYLOAD_REF,
    }),
    {
      truncated: true,
      totalChars: 38000,
      totalBytes: 42000,
      payloadRef: SAMPLE_PAYLOAD_REF,
    },
  );
  assert.deepEqual(extractA2aPayloadFields({ totalChars: 0, totalBytes: 0 }), { totalChars: 0, totalBytes: 0 });
});

test('read_a2a_payload validates arguments, clamps offset/limit, pages UTF-8 chunks, and handles errors', async () => {
  const calls = [];
  const toolNotices = [];
  const bridge = {
    async _hubApiRequest(method, url, body, opts) {
      calls.push({ method, url, body, opts });
      if (url.includes('a2a_missing')) {
        return {
          ok: false,
          httpStatus: 404,
          data: { ok: false, code: 'A2A_PAYLOAD_NOT_FOUND', error: 'Artifact expired or missing.' },
        };
      }
      if (url.includes('offset=0')) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            protocol: A2A_PROTOCOL_VERSION,
            sessionId: 's_owner_1',
            artifactId: 'a2a_abc123',
            offset: 0,
            limit: A2A_DEFAULT_PAGE_BYTES,
            bytesReturned: 10,
            totalBytes: 18,
            nextOffset: 10,
            eof: false,
            content: 'first-part',
          },
        };
      }
      return {
        ok: true,
        httpStatus: 200,
        data: {
          ok: true,
          protocol: A2A_PROTOCOL_VERSION,
          sessionId: 's_owner_1',
          artifactId: 'a2a_abc123',
          offset: 10,
          limit: A2A_MAX_PAGE_BYTES,
          bytesReturned: 8,
          totalBytes: 18,
          nextOffset: null,
          eof: true,
          content: 'end-part',
        },
      };
    },
  };

  // Missing active sessionId
  const noSidTool = buildReadA2aPayloadTool(bridge, { sessionId: '' });
  const noSidRes = await noSidTool.execute({ sessionId: 's_owner_1', artifactId: 'a2a_abc123' });
  assert.equal(noSidRes.ok, false);
  assert.equal(noSidRes.code, 'MISSING_SESSION_ID');

  const tool = buildReadA2aPayloadTool(bridge, {
    sessionId: 's_caller_1',
    onTool: (msg) => toolNotices.push(msg),
  });

  // Missing required args
  const missingArgs = await tool.execute({ sessionId: 's_owner_1', artifactId: '' });
  assert.equal(missingArgs.ok, false);
  assert.equal(missingArgs.code, 'INVALID_A2A_PAYLOAD_ARGS');

  // Invalid artifactId prefix (must start with a2a_)
  const badPrefix = await tool.execute({ sessionId: 's_owner_1', artifactId: 'msg_not_a2a' });
  assert.equal(badPrefix.ok, false);
  assert.equal(badPrefix.code, 'INVALID_A2A_ARTIFACT_ID');
  assert.equal(calls.length, 0);

  // Page 1 with default offset/limit
  const page1 = await tool.execute({ sessionId: 's_owner_1', artifactId: 'a2a_abc123' });
  assert.equal(page1.ok, true);
  assert.equal(page1.protocol, A2A_PROTOCOL_VERSION);
  assert.equal(page1.offset, 0);
  assert.equal(page1.limit, A2A_DEFAULT_PAGE_BYTES);
  assert.equal(page1.bytesReturned, 10);
  assert.equal(page1.totalBytes, 18);
  assert.equal(page1.nextOffset, 10);
  assert.equal(page1.eof, false);
  assert.equal(page1.content, 'first-part');
  assert.equal(
    calls[0].url,
    `/api/a2a/payloads/s_owner_1/a2a_abc123/page?sourceSessionId=s_caller_1&offset=0&limit=${A2A_DEFAULT_PAGE_BYTES}`,
  );
  assert.equal(calls[0].opts.timeoutMs, 15_000);
  assert.equal(toolNotices.length, 1);

  // Page 2 clamps oversized limit to A2A_MAX_PAGE_BYTES
  const page2 = await tool.execute({
    sessionId: 's_owner_1',
    artifactId: 'a2a_abc123',
    offset: 10,
    limit: 999_999,
  });
  assert.equal(page2.ok, true);
  assert.equal(page2.eof, true);
  assert.equal(page2.nextOffset, null);
  assert.equal(page2.content, 'end-part');
  assert.equal(
    calls[1].url,
    `/api/a2a/payloads/s_owner_1/a2a_abc123/page?sourceSessionId=s_caller_1&offset=10&limit=${A2A_MAX_PAGE_BYTES}`,
  );

  // Error handling returns structured failure
  const notFound = await tool.execute({ sessionId: 's_owner_1', artifactId: 'a2a_missing', offset: -5, limit: 10 });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.httpStatus, 404);
  assert.equal(notFound.code, 'A2A_PAYLOAD_NOT_FOUND');
  assert.equal(notFound.error, 'Artifact expired or missing.');
  assert.equal(
    calls[2].url,
    '/api/a2a/payloads/s_owner_1/a2a_missing/page?sourceSessionId=s_caller_1&offset=0&limit=256',
  );
});

test('ask_host_readonly preserves A2A payload fields on terminal completion', async () => {
  const bridge = {
    async _hubApiRequest(method, url) {
      if (method === 'POST' && url.endsWith('/readonly-ask')) {
        return { ok: true, httpStatus: 202, data: { ok: true, runId: 'hrq_large', status: 'running' } };
      }
      return {
        ok: true,
        httpStatus: 200,
        data: {
          ok: true,
          status: 'completed',
          targetHostId: 'host-b',
          answer: 'preview...',
          truncated: true,
          totalChars: 38000,
          totalBytes: 42000,
          payloadRef: SAMPLE_PAYLOAD_REF,
        },
      };
    },
  };

  const tool = buildAskHostReadonlyTool(bridge, { sessionId: 's_1', pollIntervalMs: 10 });
  const res = await tool.execute({ hostId: 'host-b', question: 'Dump logs', timeoutSeconds: 10 });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.equal(res.totalChars, 38000);
  assert.equal(res.totalBytes, 42000);
  assert.deepEqual(res.payloadRef, SAMPLE_PAYLOAD_REF);
});

test('run_host_action and read_host_action_result preserve A2A payload fields', async () => {
  const bridge = {
    async _hubApiRequest(method, url) {
      if (method === 'POST' && url.endsWith('/action')) {
        return { ok: true, httpStatus: 202, data: { runId: 'hac_large', decisionId: 'dec_1', status: 'pending_approval' } };
      }
      return {
        ok: true,
        httpStatus: 200,
        data: {
          status: 'completed',
          targetHostId: 'host-b',
          targetDisplayName: 'Host B',
          answer: 'preview...',
          truncated: true,
          totalChars: 38000,
          totalBytes: 42000,
          payloadRef: SAMPLE_PAYLOAD_REF,
        },
      };
    },
  };

  const runTool = buildRunHostActionTool(bridge, { sessionId: 's_1', turnId: 't_1', executionMode: 'autopilot', pollIntervalMs: 10 });
  const runRes = await runTool.execute({ hostId: 'host-b', summary: 'Run big report', task: 'Generate report', waitSeconds: 5 });
  assert.equal(runRes.ok, true);
  assert.equal(runRes.truncated, true);
  assert.equal(runRes.totalChars, 38000);
  assert.equal(runRes.totalBytes, 42000);
  assert.deepEqual(runRes.payloadRef, SAMPLE_PAYLOAD_REF);

  const readTool = buildReadHostActionResultTool(bridge, { sessionId: 's_1', pollIntervalMs: 10 });
  const readRes = await readTool.execute({ runId: 'hac_large', waitSeconds: 0 });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.truncated, true);
  assert.equal(readRes.totalChars, 38000);
  assert.equal(readRes.totalBytes, 42000);
  assert.deepEqual(readRes.payloadRef, SAMPLE_PAYLOAD_REF);
});

test('handoff_to_chief and read_chief_handoff_result preserve A2A payload fields and replyTruncated', async () => {
  const bridge = {
    async _hubApiRequest(method) {
      if (method === 'POST') {
        return { ok: true, httpStatus: 202, data: { chiefSessionId: 's_chief', turnId: 't_chief_big', queued: false } };
      }
      return {
        ok: true,
        httpStatus: 200,
        data: {
          status: 'completed',
          turnId: 't_chief_big',
          chiefSessionId: 's_chief',
          reply: 'chief preview...',
          replyTruncated: true,
          truncated: true,
          totalChars: 38000,
          totalBytes: 42000,
          payloadRef: SAMPLE_PAYLOAD_REF,
          messageId: 'm_big',
        },
      };
    },
  };

  const handoffTool = buildHandoffToChiefTool(bridge, {
    sessionId: 's_1',
    turnId: 't_1',
    executionMode: 'readonly',
    pollIntervalMs: 10,
  });
  const inlineRes = await handoffTool.execute({
    summary: 'Big fleet report',
    prompt: 'Return full fleet diagnostics',
    scope: 'readonly',
  });
  assert.equal(inlineRes.ok, true);
  assert.equal(inlineRes.replyTruncated, true);
  assert.equal(inlineRes.truncated, true);
  assert.equal(inlineRes.totalChars, 38000);
  assert.equal(inlineRes.totalBytes, 42000);
  assert.deepEqual(inlineRes.payloadRef, SAMPLE_PAYLOAD_REF);

  const readTool = buildReadChiefHandoffResultTool(bridge, { sessionId: 's_1', pollIntervalMs: 10 });
  const readRes = await readTool.execute({ turnId: 't_chief_big' });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.replyTruncated, true);
  assert.equal(readRes.truncated, true);
  assert.equal(readRes.totalChars, 38000);
  assert.equal(readRes.totalBytes, 42000);
  assert.deepEqual(readRes.payloadRef, SAMPLE_PAYLOAD_REF);
});

test('Super Master ask_agents preserves A2A payload fields and read_a2a_payload is registered in ordinary, Super Master, and Project Coordinator toolsets', async () => {
  const fakeBridge = {
    ...superMasterMethods,
    async _hubApiRequest(method, url) {
      if (method === 'POST' && url === '/api/super-master/ask-bounded') {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            runId: 'smr_big',
            truncated: true,
            totalChars: 38000,
            totalBytes: 42000,
            payloadRef: SAMPLE_PAYLOAD_REF,
            run: {
              runId: 'smr_big',
              status: 'completed',
              elapsedMs: 120,
              okCount: 1,
              results: [{
                hostId: 'host-b',
                status: 'ok',
                answer: 'preview...',
                truncated: true,
                totalChars: 38000,
                totalBytes: 42000,
                payloadRef: SAMPLE_PAYLOAD_REF,
              }],
            },
          },
        };
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    },
  };

  const askRes = await fakeBridge.askAgents({
    superMasterSessionId: 's_chief',
    question: 'Read full audit',
    targets: ['host-b'],
  });
  assert.equal(askRes.ok, true);
  assert.equal(askRes.truncated, true);
  assert.equal(askRes.totalChars, 38000);
  assert.equal(askRes.totalBytes, 42000);
  assert.deepEqual(askRes.payloadRef, SAMPLE_PAYLOAD_REF);
  assert.deepEqual(askRes.run.results[0].payloadRef, SAMPLE_PAYLOAD_REF);

  const ordinaryNames = buildOrdinaryDirectChatTools(fakeBridge, { sessionId: 's_1', turnId: 't_1' }).map((t) => t.name);
  assert.ok(ordinaryNames.includes('read_a2a_payload'));

  const smNames = fakeBridge.buildSuperMasterToolSpecs({ sessionId: 's_chief' }).map((t) => t.name);
  assert.ok(smNames.includes('read_a2a_payload'));

  const pcNames = fakeBridge.buildProjectCoordinatorToolSpecs({ sessionId: 's_pc', projectId: 'proj_1' }).map((t) => t.name);
  assert.ok(pcNames.includes('read_a2a_payload'));
});

test('read_a2a_payload is registered in policy.mjs and interactive-wrap.mjs', async () => {
  assert.equal(SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has('read_a2a_payload'), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('read_a2a_payload', 'readonly', { kind: 'custom-tool' }), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('read_a2a_payload', 'orchestrate_only', { kind: 'custom-tool' }), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('read_a2a_payload', 'readonly', { serverName: 'untrusted' }), false);
  assert.equal(
    isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: 'read_a2a_payload' }, 'readonly'),
    true,
  );
  assert.equal(
    isPermissionAllowedUnderLocalEditPolicy({ kind: 'mcp', toolName: 'read_a2a_payload', serverName: 'untrusted' }, 'readonly'),
    false,
  );

  // interactive-wrap recognizes read_a2a_payload as a HUB_READ_TOOLS probe and circuit-breaks unavailable responses
  const ac = new AbortController();
  const wrap = createInteractiveWrap({ turnId: 't_wrap', sessionId: 's_1', signal: ac.signal, onRequest: () => {} });
  wrap.start({ advisories: false });
  const wrapped = wrap.wrapTool({
    name: 'read_a2a_payload',
    async execute() {
      return { ok: false, httpStatus: 501, code: 'UNKNOWN_TOOL', error: 'Not implemented' };
    },
  });
  await wrapped.execute({ sessionId: 's_owner_1', artifactId: 'a2a_abc123', offset: 0, limit: 8192 });
  assert.equal(wrap.telemetry.probeCircuitBroken, true);
  await assert.rejects(
    () => wrapped.execute({ sessionId: 's_owner_1', artifactId: 'a2a_abc123', offset: 8192, limit: 8192 }),
    (err) => err?.code === 'PROBE_UNAVAILABLE',
  );
  wrap.stop();
});
