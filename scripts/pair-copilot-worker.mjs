#!/usr/bin/env node
/**
 * Non-interactive pairing & smoke-test helper for `adapters/copilot-worker`.
 *
 * Supports:
 *   Mode A (One-time pairing code):
 *     node scripts/pair-copilot-worker.mjs --hub https://<your-hub> --code <pairingCode> [--host-id my-pc] [--name "My Copilot"] [--write-env] [--smoke-test]
 *
 *   Mode B (Direct host token):
 *     node scripts/pair-copilot-worker.mjs --hub https://<your-hub> --host-id my-pc --token <hostToken> [--name "My Copilot"] [--write-env] [--smoke-test]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function parseCliArgs(argv = []) {
  const opts = {
    hubUrl: '',
    code: '',
    hostId: '',
    token: '',
    displayName: '',
    adapterType: 'copilot-cli',
    writeEnv: '',
    writeWindowsEnv: false,
    smokeTest: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--hub' && i + 1 < argv.length) {
      opts.hubUrl = String(argv[++i]).trim().replace(/\/+$/, '');
    } else if (arg === '--code' && i + 1 < argv.length) {
      opts.code = String(argv[++i]).trim();
    } else if ((arg === '--host-id' || arg === '--agent-id') && i + 1 < argv.length) {
      opts.hostId = String(argv[++i]).trim();
    } else if (arg === '--token' && i + 1 < argv.length) {
      opts.token = String(argv[++i]).trim();
    } else if (arg === '--name' && i + 1 < argv.length) {
      opts.displayName = String(argv[++i]).trim();
    } else if (arg === '--adapter' && i + 1 < argv.length) {
      opts.adapterType = String(argv[++i]).trim();
    } else if (arg === '--write-env') {
      const next = argv[i + 1];
      if (next && !String(next).startsWith('--')) {
        opts.writeEnv = String(argv[++i]).trim();
      } else {
        opts.writeEnv = '.env.copilot-worker';
      }
    } else if (arg === '--write-windows-env') {
      opts.writeWindowsEnv = true;
    } else if (arg === '--smoke-test') {
      opts.smokeTest = true;
    } else if (arg === '--json') {
      opts.json = true;
    }
  }
  return opts;
}

export function validatePairingOptions(opts) {
  if (!opts.hubUrl || !/^https?:\/\//i.test(opts.hubUrl)) {
    throw new Error('Missing or invalid --hub URL (must start with https:// or http://).');
  }
  if (!opts.code && !opts.token) {
    throw new Error('Provide either --code <pairingCode> or --token <hostToken>.');
  }
  if (!opts.code && opts.token && !opts.hostId) {
    throw new Error('--host-id is required when pairing with --token.');
  }
}

export async function runHealthCheck(hubUrl, fetchImpl = globalThis.fetch) {
  const cleanHub = String(hubUrl || '').replace(/\/+$/, '');
  const res = await fetchImpl(`${cleanHub}/api/health`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok !== true) {
    throw new Error(`Health check failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

export async function exchangePairingCode({
  hubUrl,
  code,
  hostId = '',
  displayName = '',
  adapterType = 'copilot-cli',
  fetchImpl = globalThis.fetch,
}) {
  const cleanHub = String(hubUrl || '').replace(/\/+$/, '');
  const res = await fetchImpl(`${cleanHub}/api/hosts/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      pairingCode: code,
      ...(hostId ? { agentId: hostId } : {}),
      ...(displayName ? { displayName } : {}),
      adapterType,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok || !data.hostToken || !data.hostId) {
    throw new Error(`Pairing failed (${res.status}): ${data.error || 'Unknown error'}`);
  }
  return data;
}

export async function runHeartbeatSmoke({
  hubUrl,
  hostId,
  hostToken,
  displayName,
  adapterType = 'copilot-cli',
  fetchImpl = globalThis.fetch,
}) {
  const cleanHub = String(hubUrl || '').replace(/\/+$/, '');
  const res = await fetchImpl(`${cleanHub}/api/hosts/heartbeat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hub-host-id': hostId,
      'x-hub-host-token': hostToken,
    },
    body: JSON.stringify({
      displayName: displayName || hostId,
      adapterType,
      status: 'online',
      machine: os.hostname(),
      models: [],
      workspaces: [],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(`Heartbeat smoke test failed (${res.status}): ${data.error || 'Unknown error'}`);
  }
  return data;
}

export function formatEnvFile({ hubUrl, hostId, hostToken, displayName, envPrefix = 'COPILOT_HUB' }) {
  const cleanLine = (val) => String(val || '').replace(/[\r\n]/g, '').trim();
  return [
    '# Generated by scripts/pair-copilot-worker.mjs — DO NOT COMMIT THIS FILE',
    `${envPrefix}_URL=${cleanLine(hubUrl)}`,
    `${envPrefix}_HOST_ID=${cleanLine(hostId)}`,
    `${envPrefix}_HOST_TOKEN=${cleanLine(hostToken)}`,
    `${envPrefix}_DISPLAY_NAME=${cleanLine(displayName || hostId)}`,
    '',
  ].join('\n');
}

function writeWindowsUserEnvVars({ hubUrl, hostId, hostToken, displayName, envPrefix = 'COPILOT_HUB' }) {
  if (process.platform !== 'win32') {
    throw new Error('--write-windows-env is only supported on Windows.');
  }
  const entries = [
    [`${envPrefix}_URL`, hubUrl],
    [`${envPrefix}_HOST_ID`, hostId],
    [`${envPrefix}_HOST_TOKEN`, hostToken],
    [`${envPrefix}_DISPLAY_NAME`, displayName || hostId],
  ];
  for (const [key, val] of entries) {
    execFileSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Environment]::SetEnvironmentVariable($env:WAH_KEY, $env:WAH_VAL, "User")',
    ], {
      env: { ...process.env, WAH_KEY: key, WAH_VAL: String(val || '') },
      stdio: 'ignore',
    });
  }
}

export async function pairCopilotWorker(opts, { fetchImpl = globalThis.fetch } = {}) {
  validatePairingOptions(opts);
  const envPrefix = opts.adapterType === 'dsh' ? 'DSH_HUB' : 'COPILOT_HUB';

  let health = null;
  if (opts.smokeTest) {
    health = await runHealthCheck(opts.hubUrl, fetchImpl);
  }

  let hostId = opts.hostId;
  let hostToken = opts.token;
  let displayName = opts.displayName || `${os.hostname()}-copilot`;
  let adapterType = opts.adapterType || 'copilot-cli';

  if (opts.code) {
    const paired = await exchangePairingCode({
      hubUrl: opts.hubUrl,
      code: opts.code,
      hostId: opts.hostId,
      displayName: opts.displayName || `${os.hostname()}-copilot`,
      adapterType,
      fetchImpl,
    });
    hostId = paired.hostId;
    hostToken = paired.hostToken;
    displayName = paired.displayName || displayName;
    adapterType = paired.adapterType || adapterType;
  }

  let writtenEnvPath = '';
  if (opts.writeEnv) {
    writtenEnvPath = path.resolve(process.cwd(), opts.writeEnv);
    const content = formatEnvFile({
      hubUrl: opts.hubUrl,
      hostId,
      hostToken,
      displayName,
      envPrefix,
    });
    fs.writeFileSync(writtenEnvPath, content, { encoding: 'utf8', mode: 0o600 });
  }

  if (opts.writeWindowsEnv) {
    writeWindowsUserEnvVars({
      hubUrl: opts.hubUrl,
      hostId,
      hostToken,
      displayName,
      envPrefix,
    });
  }

  let heartbeat = null;
  if (opts.smokeTest) {
    heartbeat = await runHeartbeatSmoke({
      hubUrl: opts.hubUrl,
      hostId,
      hostToken,
      displayName,
      adapterType,
      fetchImpl,
    });
  }

  return {
    ok: true,
    hubUrl: opts.hubUrl,
    hostId,
    displayName,
    adapterType,
    envPrefix,
    writtenEnvPath: writtenEnvPath || null,
    windowsEnvWritten: Boolean(opts.writeWindowsEnv),
    health,
    heartbeatOk: Boolean(heartbeat && heartbeat.ok),
  };
}

function printUsage() {
  console.log([
    'Usage:',
    '  node scripts/pair-copilot-worker.mjs --hub <hubUrl> --code <pairingCode> [--host-id <id>] [--name <name>] [--write-env [path]] [--write-windows-env] [--smoke-test] [--json]',
    '  node scripts/pair-copilot-worker.mjs --hub <hubUrl> --host-id <id> --token <hostToken> [--name <name>] [--write-env [path]] [--write-windows-env] [--smoke-test] [--json]',
  ].join('\n'));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    process.exit(0);
  }
  pairCopilotWorker(opts)
    .then((result) => {
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`[pair-copilot-worker] Paired host '${result.hostId}' (${result.displayName}) with ${result.hubUrl}`);
        if (result.writtenEnvPath) {
          console.log(`[pair-copilot-worker] Wrote env file (0600): ${result.writtenEnvPath}`);
        }
        if (result.windowsEnvWritten) {
          console.log(`[pair-copilot-worker] Saved ${result.envPrefix}_* to Windows User environment variables.`);
        }
        if (result.heartbeatOk) {
          console.log('[pair-copilot-worker] Smoke test PASSED: /api/health + /api/hosts/heartbeat verified.');
        }
      }
    })
    .catch((err) => {
      console.error(`[pair-copilot-worker] ERROR: ${err.message}`);
      process.exit(1);
    });
}
