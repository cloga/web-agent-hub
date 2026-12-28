import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDeviceSensoryTools } from '../../shared/bridge/device-tools.mjs';
import { buildAskHostReadonlyTool } from '../../shared/bridge/host-readonly-ask.mjs';

test('device_get_diagnostics dispatches get_diagnostics and returns zero-LLM diagnostics payload', async () => {
  const calls = [];
  const bridge = {
    async _hubApiRequest(method, url, body) {
      calls.push({ method, url, body });
      if (method === 'GET' && url.startsWith('/api/devices?')) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            devices: [{
              deviceId: 'stackchan',
              displayName: 'StackChan',
              kind: 'stackchan',
              online: true,
              diagnostics: { lastDiagnostics: { lastError: 'Azure TTS 401' } },
            }],
          },
        };
      }
      if (method === 'POST' && url.includes('/command')) {
        return { ok: true, httpStatus: 200, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd_1' } } };
      }
      if (method === 'GET' && url.includes('/commands/cmd_1')) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            status: 'completed',
            result: { ok: true, diagnostics: { recentLogs: [{ level: 'warn', message: '401' }] } },
          },
        };
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    },
  };

  const tools = buildDeviceSensoryTools(bridge, { sessionId: 's_1' });
  const listTool = tools.find((t) => t.name === 'list_devices');
  const diagTool = tools.find((t) => t.name === 'device_get_diagnostics');
  assert.ok(diagTool);

  const listed = await listTool.execute();
  assert.equal(listed.devices[0].diagnostics.lastDiagnostics.lastError, 'Azure TTS 401');

  const diagRes = await diagTool.execute({ logLimit: 20, asrLimit: 10 });
  assert.equal(diagRes.ok, true);
  assert.equal(diagRes.diagnostics.recentLogs[0].message, '401');
});

test('ask_host_readonly posts directly to target host and polls until completed', async () => {
  let pollCount = 0;
  const bridge = {
    async _hubApiRequest(method, url, body) {
      if (method === 'POST' && url === '/api/hosts/home-dell-7400-copilot/readonly-ask') {
        assert.equal(body.sourceSessionId, 's_1');
        assert.equal(body.hopCount, 0);
        return { ok: true, httpStatus: 202, data: { ok: true, runId: 'hrq_123', status: 'running' } };
      }
      if (method === 'GET' && url.startsWith('/api/hosts/readonly-ask/hrq_123')) {
        pollCount += 1;
        if (pollCount === 1) return { ok: true, httpStatus: 200, data: { ok: true, status: 'running' } };
        return {
          ok: true,
          httpStatus: 200,
          data: { ok: true, status: 'completed', targetHostId: 'home-dell-7400-copilot', answer: 'All healthy' },
        };
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    },
  };

  const tool = buildAskHostReadonlyTool(bridge, { sessionId: 's_1', pollIntervalMs: 10 });
  const res = await tool.execute({ hostId: 'home-dell-7400-copilot', question: 'Check service', timeoutSeconds: 10 });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.answer, 'All healthy');
  assert.equal(pollCount, 2);
});
