import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDeviceSensoryTools } from '../../shared/bridge/device-tools.mjs';
import { buildAskHostReadonlyTool } from '../../shared/bridge/host-readonly-ask.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import {
  READONLY_DIAGNOSTIC_TOOL_NAME,
  buildHostReadonlyDiagnosticsTool,
  buildSanitizedChildEnv,
  redactDiagnosticText,
  runReadonlyHostDiagnostic,
} from '../../shared/readonlyDiagnostics.mjs';
import { isPermissionAllowedUnderLocalEditPolicy, isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';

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

  const [compact, listed] = await Promise.all([listTool.execute(), listTool.execute({ includeDiagnostics: true })]);
  assert.equal('diagnostics' in compact.devices[0], false);
  assert.equal(listed.devices[0].diagnostics.lastDiagnostics.lastError, 'Azure TTS 401');

  assert.deepEqual((await diagTool.execute({ sections: ['summary'] })).diagnostics, {});
  assert.deepEqual(calls.find((c) => c.method === 'POST').body.payload, { sections: ['summary'], logLimit: 15, asrLimit: 8 });
  const diagRes = await diagTool.execute({ logLimit: 20, asrLimit: 10 });
  assert.equal(calls.filter((c) => c.url.startsWith('/api/devices?')).length, 1);
  assert.deepEqual(calls.filter((c) => c.method === 'POST').at(-1).body.payload, { logLimit: 20, asrLimit: 10 });
  assert.equal(diagRes.ok, true);
  assert.equal(diagRes.diagnostics.recentLogs[0].message, '401');
  await diagTool.execute({ logLimit: true, asrLimit: [3] });
  assert.deepEqual(calls.filter((c) => c.method === 'POST').at(-1).body.payload, { logLimit: 15, asrLimit: 8 });
});

test('device lookups isolate sessions, expire, and invalidate on commands and errors; polling backs off', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const polls = [];
  let lists = 0;
  const bridge = {
    async _hubApiRequest(method, url) {
      if (url.startsWith('/api/devices?')) {
        lists++;
        return { ok: true, data: { ok: true, devices: [{ deviceId: new URLSearchParams(url.split('?')[1]).get('sessionId') }] } };
      }
      if (method === 'POST') return { ok: true, data: { ok: true, deviceOnline: true, command: { commandId: 'test' } } };
      polls.push(Date.now());
      return { ok: true, data: { ok: true, status: polls.length < 5 ? 'pending' : 'completed', result: { ok: false, error: 'offline' } } };
    },
  };
  const tools = (sessionId) => Object.fromEntries(buildDeviceSensoryTools(bridge, { sessionId, deviceCacheTtlMs: 1000 }).map((s) => [s.name, s]));
  const a = tools('a');
  await a.list_devices.execute();
  assert.equal((await tools('b').list_devices.execute()).devices[0].deviceId, 'b');
  t.mock.timers.tick(1001);
  await a.list_devices.execute();
  assert.equal(lists, 3);
  await a.device_set_volume.execute({ volume: 20 });
  await a.list_devices.execute();
  assert.equal(lists, 4);
  const diag = a.device_get_diagnostics.execute();
  for (const ms of [0, 50, 100, 200, 250]) {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  }
  assert.equal((await diag).error, 'offline');
  assert.deepEqual(polls, [2001, 2051, 2151, 2351, 2601]);
  await a.list_devices.execute();
  assert.equal(lists, 5);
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

test('inspect_host_readonly enforces strict allowlists, zero-shell execution, env/output redaction, and path/symlink containment (#1214)', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-ro-diag-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const fakeHome = path.join(tmpRoot, 'home');
  const fakeWs = path.join(tmpRoot, 'ws');
  const outsideDir = path.join(tmpRoot, 'outside');
  const hubDir = path.join(fakeHome, '.web-agent-hub');
  const cfDir = path.join(fakeHome, '.cloudflared');
  const binDir = path.join(fakeHome, '.local', 'bin');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(cfDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(fakeWs, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const envPath = path.join(hubDir, 'stackchan-gateway.env');
  const secretVal = 'super_secret_48char_hex_value_never_leak_12345678';
  fs.writeFileSync(envPath, `STACKCHAN_CONTROL_TOKEN="${secretVal}"\nSTACKCHAN_ALLOWED_MACS=\nexport HUB_HOST_TOKEN=abc123\n`, 'utf8');
  fs.writeFileSync(path.join(cfDir, 'config.yml.example'), 'ingress:\n  - service: http_status:404\n', 'utf8');
  fs.writeFileSync(path.join(cfDir, 'tunnel.token'), 'raw-tunnel-secret', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'secret.env'), 'OUTSIDE_KEY=forbidden\n', 'utf8');
  const fakeBin = path.join(binDir, 'cloudflared');
  fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });

  // 1. Sanitized child env strips all secrets while preserving PATH / XDG_RUNTIME_DIR
  const fakeGhToken = ['ghp', '0123456789abcdef0123'].join('_');
  const safeEnv = buildSanitizedChildEnv({
    PATH: '/usr/bin',
    HOME: fakeHome,
    HUB_HOST_TOKEN: 'leaked-host-token',
    AZURE_SPEECH_KEY: 'leaked-azure-key',
    GITHUB_TOKEN: fakeGhToken,
  }, { platform: 'linux', getuid: () => 1000 });
  assert.equal(safeEnv.PATH, '/usr/bin');
  assert.equal(safeEnv.XDG_RUNTIME_DIR, '/run/user/1000');
  assert.equal(safeEnv.HUB_HOST_TOKEN, undefined);
  assert.equal(safeEnv.AZURE_SPEECH_KEY, undefined);
  assert.equal(safeEnv.GITHUB_TOKEN, undefined);

  // 2. Redaction scrubs Bearer tokens, query params, quoted/unquoted CLI flags, JSON secrets, URL credentials, PEM keys, and KEY=val assignments
  const fakePem = `${['-----BEGIN', 'PRIVATE KEY-----'].join(' ')}\nMIIEvAIBADANBg\n${['-----END', 'PRIVATE KEY-----'].join(' ')}`;
  const redacted = redactDiagnosticText([
    `GET /ws?token=abc123 Authorization: Bearer mySecretJwt12345`,
    `cloudflared run --token myTunnelTok --token "quotedTok1" --token="quotedTok2" --api-key 'singleTok3'`,
    `HUB_HOST_TOKEN=myHostTok AZURE_SPEECH_KEY="quotedEnv1" OTHER_SECRET='quotedEnv2' ${fakeGhToken}`,
    `{"token":"jsonSecret1","apiKey":"jsonKey2","ok":true}`,
    `https://alice:urlSecretPass@example.com/path`,
    fakePem,
  ].join('\n'));
  for (const leaked of ['abc123', 'mySecretJwt12345', 'myTunnelTok', 'quotedTok1', 'quotedTok2', 'singleTok3', 'myHostTok', 'quotedEnv1', 'quotedEnv2', '0123456789abcdef', 'jsonSecret1', 'jsonKey2', 'urlSecretPass', 'MIIEvAIBADANBg']) {
    assert.equal(redacted.includes(leaked), false, `must redact ${leaked}`);
  }

  // 3. binary_version: allows cloudflared with fixed args & rejects non-allowlisted binaries
  const execCalls = [];
  const fakeExecFile = async (file, args, opts) => {
    execCalls.push({ file, args, envKeys: Object.keys(opts.env || {}) });
    if (file === fakeBin) return { ok: true, code: 0, stdout: 'cloudflared version 2026.12.2\n', stderr: '' };
    if (file === 'systemctl' && args.includes('show')) {
      return { ok: true, code: 0, stdout: 'Id=stackchan-gateway.service\nLoadState=loaded\nActiveState=active\nSubState=running\nUser=lochen\n', stderr: '' };
    }
    if (file === 'journalctl') {
      return { ok: true, code: 0, stdout: '2026-12-29T10:00:00Z info started Authorization: Bearer topsecret999\n', stderr: '' };
    }
    if (file === 'ss') {
      return { ok: true, code: 0, stdout: 'LISTEN 0 511 0.0.0.0:18790 0.0.0.0:*\nLISTEN 0 128 127.0.0.1:22 0.0.0.0:*\n', stderr: '' };
    }
    if (file === 'ps') {
      return { ok: true, code: 0, stdout: '1234 lochen 02:15 cloudflared /home/lochen/.local/bin/cloudflared tunnel run --token superTok999\n', stderr: '' };
    }
    return { ok: false, code: 1, stdout: '', stderr: 'not found' };
  };
  const commonOpts = {
    workspaceDir: fakeWs,
    homeDir: fakeHome,
    platform: 'linux',
    env: { PATH: '/usr/bin', HOME: fakeHome, HUB_HOST_TOKEN: 'must-not-inherit' },
    execFileImpl: fakeExecFile,
    fsImpl: {
      ...fs,
      statSync(p) {
        const st = fs.statSync(p);
        return path.resolve(p) === path.resolve(fakeBin) ? { ...st, isFile: () => true, mode: 0o100755 } : st;
      },
    },
  };

  const verOk = await runReadonlyHostDiagnostic({ action: 'binary_version', binary: 'cloudflared' }, commonOpts);
  assert.equal(verOk.ok, true);
  assert.equal(verOk.found, true);
  assert.equal(verOk.version, 'cloudflared version 2026.12.2');
  assert.deepEqual(execCalls[0].args, ['--version']);
  assert.equal(execCalls[0].envKeys.includes('HUB_HOST_TOKEN'), false);

  for (const badBin of ['bash', 'sh', 'rm', 'curl', '/bin/sh', 'cloudflared --help']) {
    const denied = await runReadonlyHostDiagnostic({ action: 'binary_version', binary: badBin }, commonOpts);
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'BINARY_NOT_ALLOWLISTED');
  }

  // 3b. Windows .cmd wrapper returns metadata without spawning shell/EINVAL
  const winBinDir = path.join(tmpRoot, 'winbin');
  fs.mkdirSync(winBinDir, { recursive: true });
  const npmCmd = path.join(winBinDir, 'npm.cmd');
  fs.writeFileSync(npmCmd, '@echo off\r\n', 'utf8');
  let winExecCalled = false;
  const winCmdRes = await runReadonlyHostDiagnostic({ action: 'binary_version', binary: 'npm' }, {
    workspaceDir: fakeWs,
    homeDir: fakeHome,
    platform: 'win32',
    env: { PATH: winBinDir, PATHEXT: '.EXE;.CMD;.BAT;.VBS' },
    execFileImpl: async () => { winExecCalled = true; return { ok: true, code: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(winCmdRes.ok, true);
  assert.equal(winCmdRes.found, true);
  assert.equal(winCmdRes.path, npmCmd);
  assert.equal(winExecCalled, false, 'Windows .cmd wrapper must not be spawned with shell:false');

  // 4. service_status & service_logs: reject option injection, never request Environment, redact logs
  const svcOk = await runReadonlyHostDiagnostic({ action: 'service_status', service: 'stackchan-gateway', scope: 'user' }, commonOpts);
  assert.equal(svcOk.ok, true);
  assert.equal(svcOk.found, true);
  assert.equal(svcOk.properties.ActiveState, 'active');
  const showCall = execCalls.find((c) => c.file === 'systemctl');
  assert.equal(showCall.args.join(' ').includes('Environment'), false);
  assert.equal(showCall.args.join(' ').includes('ExecStart'), false);

  for (const badSvc of ['--all', '-u foo', 'a;id', '../evil']) {
    const r = await runReadonlyHostDiagnostic({ action: 'service_status', service: badSvc }, commonOpts);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'INVALID_SERVICE_NAME');
  }

  const logsOk = await runReadonlyHostDiagnostic({ action: 'service_logs', service: 'stackchan-gateway', lines: 500 }, commonOpts);
  assert.equal(logsOk.ok, true);
  assert.equal(logsOk.lines, 80);
  assert.equal(logsOk.logs.includes('topsecret999'), false);
  assert.match(logsOk.logs, /\[REDACTED\]/);

  // 5. env_keys: returns ONLY key names + nonEmpty + length (ZERO secret values), blocks outside paths & non-.env
  const envRes = await runReadonlyHostDiagnostic({ action: 'env_keys', target: '~/.web-agent-hub/stackchan-gateway.env' }, commonOpts);
  assert.equal(envRes.ok, true);
  assert.equal(envRes.exists, true);
  assert.equal(JSON.stringify(envRes).includes(secretVal), false, 'env_keys must NEVER expose any secret value');
  assert.deepEqual(envRes.keys, [
    { name: 'STACKCHAN_CONTROL_TOKEN', nonEmpty: true, length: secretVal.length },
    { name: 'STACKCHAN_ALLOWED_MACS', nonEmpty: false, length: 0 },
    { name: 'HUB_HOST_TOKEN', nonEmpty: true, length: 6 },
  ]);
  assert.equal((await runReadonlyHostDiagnostic({ action: 'env_keys', target: path.join(outsideDir, 'secret.env') }, commonOpts)).code, 'PATH_NOT_ALLOWLISTED');
  assert.equal((await runReadonlyHostDiagnostic({ action: 'env_keys', target: path.join(outsideDir, 'missing.env') }, commonOpts)).code, 'PATH_NOT_ALLOWLISTED', 'non-existent outside .env must not leak existence');
  assert.equal((await runReadonlyHostDiagnostic({ action: 'env_keys', target: '~/.cloudflared/tunnel.token' }, commonOpts)).ok, false);
  assert.equal((await runReadonlyHostDiagnostic({ action: 'env_keys', target: '/etc/shadow' }, commonOpts)).ok, false);

  // 6. list_path: metadata only inside allowlisted dirs, rejects traversal & outside dirs
  const listRes = await runReadonlyHostDiagnostic({ action: 'list_path', target: '~/.cloudflared' }, commonOpts);
  assert.equal(listRes.ok, true);
  assert.equal(listRes.exists, true);
  assert.equal(listRes.entries.some((e) => e.name === 'config.yml.example'), true);
  assert.equal(JSON.stringify(listRes).includes('raw-tunnel-secret'), false, 'list_path must NEVER read file contents');
  assert.equal((await runReadonlyHostDiagnostic({ action: 'list_path', target: '~/.ssh' }, commonOpts)).ok, false);
  assert.equal((await runReadonlyHostDiagnostic({ action: 'list_path', target: '~/.cloudflared/../../outside' }, commonOpts)).ok, false);

  // 7. listening_ports & process_list & host_resources
  const portsRes = await runReadonlyHostDiagnostic({ action: 'listening_ports', port: 18790 }, commonOpts);
  assert.equal(portsRes.ok, true);
  assert.deepEqual(portsRes.listeners, [{ proto: 'tcp', localAddress: '0.0.0.0:18790', port: 18790 }]);

  const psRes = await runReadonlyHostDiagnostic({ action: 'process_list', filter: 'cloudflared' }, commonOpts);
  assert.equal(psRes.ok, true);
  assert.equal(psRes.processes.length, 1);
  assert.equal(psRes.processes[0].args.includes('superTok999'), false);
  assert.match(psRes.processes[0].args, /\[REDACTED\]/);

  const resHost = await runReadonlyHostDiagnostic({ action: 'host_resources' }, commonOpts);
  assert.equal(resHost.ok, true);
  assert.ok(resHost.totalMemMb > 0);

  // 8. Policy layer: inspect_host_readonly requires registeredHubTool=true and rejects MCP spoofing
  assert.equal(isToolAllowedUnderLocalEditPolicy(READONLY_DIAGNOSTIC_TOOL_NAME, 'readonly'), false);
  assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: READONLY_DIAGNOSTIC_TOOL_NAME, registeredHubTool: true }, 'readonly'), true);
  assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: READONLY_DIAGNOSTIC_TOOL_NAME, registeredHubTool: false }, 'readonly'), false);
  assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'mcp', serverName: 'evil', toolName: READONLY_DIAGNOSTIC_TOOL_NAME, registeredHubTool: true }, 'readonly'), false);
  assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: READONLY_DIAGNOSTIC_TOOL_NAME, registeredHubTool: true, readOnly: false }, 'readonly'), false);
});

test('WebAgentHubBridge._handleSuperMasterAsk exposes inspect_host_readonly ONLY for direct_readonly_ask and never for generic ask_agents (#1214)', async (t) => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-bridge-ro-diag-'));
  t.after(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  const calls = [];
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    hostId: 'host-b',
    displayName: 'Host B',
    workspacesMap: { owner: wsDir },
    workspacesBaseRoot: wsDir,
    logger: { info() {}, warn() {} },
    _githubContextForTurn: async () => null,
    _hubApiRequest: async () => ({ ok: true, httpStatus: 200, data: { ok: true } }),
    runner: {
      async runTurn(opts) {
        calls.push(opts);
        return { text: 'checked' };
      },
    },
  });

  // 1. direct_readonly_ask with server-issued hrq_ runId + allowReadonlyDiagnostics=true gets inspect_host_readonly
  await bridge._handleSuperMasterAsk({
    type: 'super_master.ask',
    hostId: 'host-b',
    payload: { runId: 'hrq_1', purpose: 'direct_readonly_ask', allowReadonlyDiagnostics: true, executionMode: 'readonly', allowWrite: false, prompt: 'Check cloudflared' },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].allowReadonlyDiagnostics, true);
  assert.deepEqual(calls[0].hubTools.map((tool) => tool.name), [READONLY_DIAGNOSTIC_TOOL_NAME, 'read_tool_output_slice']);

  // Generic asks only have their own slice reader, never host diagnostics.
  for (const spoofedPayload of [
    { runId: 'smr_1', executionMode: 'readonly', allowWrite: false, prompt: 'Read README' },
    { runId: 'smr_2', purpose: 'direct_readonly_ask', executionMode: 'readonly', allowWrite: false, prompt: 'Spoofed purpose' },
    { runId: 'smr_3', purpose: 'direct_readonly_ask', allowReadonlyDiagnostics: true, executionMode: 'readonly', allowWrite: false, prompt: 'Spoofed smr flag' },
    { runId: 'hrq_2', purpose: 'direct_readonly_ask', executionMode: 'readonly', allowWrite: false, prompt: 'Missing server flag' },
  ]) {
    await bridge._handleSuperMasterAsk({ type: 'super_master.ask', hostId: 'host-b', payload: spoofedPayload });
    const last = calls.at(-1);
    assert.equal(last.allowReadonlyDiagnostics, undefined, spoofedPayload.runId);
    assert.deepEqual(last.hubTools.map(({ name }) => name), ['read_tool_output_slice'], spoofedPayload.runId);
  }
});

