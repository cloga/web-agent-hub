import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanSourceText } from '../source-sanitization.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const INSTALL_SH = path.join(REPO_ROOT, 'web', 'install.sh');
const INSTALL_PS1 = path.join(REPO_ROOT, 'web', 'install.ps1');
const SWA_CONFIG = path.join(REPO_ROOT, 'web', 'staticwebapp.config.json');

function findShell(candidates) {
  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (!res.error && res.status === 0) return bin;
    if (bin === 'powershell.exe') {
      const ps = spawnSync(bin, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      if (!ps.error && ps.status === 0) return bin;
    }
  }
  return null;
}

const PS_BIN = process.platform === 'win32'
  ? findShell(['pwsh', 'powershell.exe'])
  : findShell(['pwsh']);

const BASH_BIN = (() => {
  const direct = findShell(['bash']);
  if (direct) return direct;
  if (process.platform === 'win32') {
    const gitBash = path.join(process.env.ProgramFiles || '', 'Git', 'bin', 'bash.exe');
    if (fs.existsSync(gitBash)) return gitBash;
  }
  return null;
})();

test('staticwebapp.config.json exposes /install.sh and /install.ps1 with proper MIME types', () => {
  const config = JSON.parse(fs.readFileSync(SWA_CONFIG, 'utf8'));
  const exclude = config.navigationFallback?.exclude || [];
  assert.ok(exclude.includes('/install.sh'), 'navigationFallback.exclude must include /install.sh');
  assert.ok(exclude.includes('/install.ps1'), 'navigationFallback.exclude must include /install.ps1');
  assert.equal(config.mimeTypes?.['.sh'], 'text/x-shellscript; charset=utf-8');
  assert.equal(config.mimeTypes?.['.ps1'], 'text/plain; charset=utf-8');
});

test('installer scripts satisfy line-budget, secret-hygiene, and sanitization guardrails', () => {
  for (const [label, filePath] of [['web/install.sh', INSTALL_SH], ['web/install.ps1', INSTALL_PS1]]) {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    assert.ok(lines.length < 400, `${label} should stay well under 400 lines (got ${lines.length} lines)`);
    if (label.endsWith('.sh')) {
      assert.equal(content.includes('\r'), false, `${label} must use LF line endings for Linux/macOS bash`);
    }

    // Must not echo or log hostToken or token env values
    assert.doesNotMatch(content, /(?:echo|printf|Write-Host|Write-Output|console\.log)[^\r\n]*hostToken/i, `${label} must not print hostToken`);
    assert.doesNotMatch(content, /(?:echo|printf|Write-Host|Write-Output|console\.log)[^\r\n]*_HOST_TOKEN/i, `${label} must not print *_HOST_TOKEN`);

    // Must not pipe third-party URLs into sh/bash
    assert.doesNotMatch(content, /curl[^\r\n]*https?:\/\/[^\r\n]*\|\s*(?:ba)?sh\b/i, `${label} must not curl|sh third-party URLs`);

    // Must enforce SHA-256 verification and path traversal guard
    assert.match(content, /sha256/i, `${label} must verify SHA-256`);
    assert.match(content, /isSafeRel|Path traversal/i, `${label} must guard against bundle path traversal`);

    // Must pass repo source sanitization (zero local Windows paths, secrets, etc.)
    const findings = scanSourceText(label, content);
    assert.deepEqual(findings, [], `${label} has source sanitization findings: ${JSON.stringify(findings)}`);
  }
});

test('web/install.ps1 parses with zero PowerShell AST errors', { skip: !PS_BIN }, () => {
  const cmd = [
    '$tokens = $null; $errors = $null;',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($env:WAH_PS1, [ref]$tokens, [ref]$errors);',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.ToString() }; exit 1 }',
    'Write-Output "PARSE_OK"',
  ].join(' ');
  const res = spawnSync(PS_BIN, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, WAH_PS1: INSTALL_PS1 },
  });
  assert.equal(res.status, 0, `PowerShell AST parse failed:\n${res.stderr}\n${res.stdout}`);
  assert.match(res.stdout, /PARSE_OK/);
});

test('web/install.ps1 -DryRun works via direct invocation and iex without modifying profile', { skip: !PS_BIN }, async (t) => {
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'wah-ps1-dryrun-'));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  const env = { ...process.env, USERPROFILE: fakeHome, WEB_AGENT_HUB_URL: '' };

  // Direct script invocation
  const direct = spawnSync(
    PS_BIN,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-File', INSTALL_PS1,
      '-DryRun',
      '-Hub', 'https://example.test',
      '-Code', 'pair_1234567890abcdef',
    ],
    { encoding: 'utf8', windowsHide: true, env },
  );
  assert.equal(direct.status, 0, `Direct -DryRun failed:\n${direct.stderr}\n${direct.stdout}`);
  assert.match(direct.stdout, /\[dry-run\] Adapter: copilot-cli/);
  assert.match(direct.stdout, /https:\/\/example\.test/);
  assert.equal(fs.existsSync(path.join(fakeHome, '.web-agent-hub')), false, 'DryRun must not create .web-agent-hub');

  // Invoke-Expression (irm ... | iex; Install-WebAgentHub ...) pattern
  const iexRes = spawnSync(
    PS_BIN,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-Content -LiteralPath $env:WAH_PS1 -Raw | Invoke-Expression; Install-WebAgentHub -DryRun -Hub https://example.test -Code pair_1234567890abcdef',
    ],
    { encoding: 'utf8', windowsHide: true, env: { ...env, WAH_PS1: INSTALL_PS1 } },
  );
  assert.equal(iexRes.status, 0, `iex -DryRun failed:\n${iexRes.stderr}\n${iexRes.stdout}`);
  assert.match(iexRes.stdout, /\[dry-run\] Adapter: copilot-cli/);
  assert.equal(fs.existsSync(path.join(fakeHome, '.web-agent-hub')), false, 'iex DryRun must not create .web-agent-hub');
});

test('web/install.sh passes bash -n syntax check, --help, and --dry-run without modifying HOME', { skip: !BASH_BIN }, async (t) => {
  const syntax = spawnSync(BASH_BIN, ['-n', INSTALL_SH], { encoding: 'utf8', windowsHide: true });
  assert.equal(syntax.status, 0, `bash -n failed:\n${syntax.stderr}`);

  const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'wah-sh-dryrun-'));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: fakeHome, WEB_AGENT_HUB_URL: '' };

  const help = spawnSync(BASH_BIN, [INSTALL_SH, '--help'], { encoding: 'utf8', windowsHide: true, env });
  assert.equal(help.status, 0, `--help failed:\n${help.stderr}`);
  assert.match(help.stdout, /Web Agent Hub Installer/);

  const dryRun = spawnSync(
    BASH_BIN,
    [INSTALL_SH, '--dry-run', '--hub', 'https://example.test', '--code', 'pair_1234567890abcdef'],
    { encoding: 'utf8', windowsHide: true, env },
  );
  assert.equal(dryRun.status, 0, `--dry-run failed:\n${dryRun.stderr}\n${dryRun.stdout}`);
  assert.match(dryRun.stdout, /\[dry-run\] Adapter: copilot-cli/);
  assert.match(dryRun.stdout, /https:\/\/example\.test/);
  assert.equal(fs.existsSync(path.join(fakeHome, '.web-agent-hub')), false, '--dry-run must not create .web-agent-hub');
});

test('installer scripts handle reinstall restarts and safe non-sourcing env loading', () => {
  const sh = fs.readFileSync(INSTALL_SH, 'utf8');
  const ps1 = fs.readFileSync(INSTALL_PS1, 'utf8');

  // macOS wrapper must parse worker.env line-by-line instead of sourcing it.
  assert.doesNotMatch(sh, /\bsource\s+"?\$\{?COPILOT_ENV_FILE/);
  assert.match(sh, /export "\\\$\{line%%=\*\}=\\\$\{line#\*=\}"/);

  // Linux systemd reinstall/token rotation must explicitly restart active units.
  assert.doesNotMatch(sh, /systemctl --user enable --now\b/);
  assert.match(sh, /systemctl --user enable web-agent-hub-copilot\.service && systemctl --user restart web-agent-hub-copilot\.service/);
  assert.match(sh, /systemctl --user enable web-agent-hub-dsh\.service && systemctl --user restart web-agent-hub-dsh\.service/);

  // Windows reinstall/token rotation must stop existing worker processes before swapping runtime\current.
  const stopIdx = ps1.indexOf('Stop-ExistingWorkerProcesses\n    Start-Sleep');
  const extractIdx = ps1.indexOf('fs.renameSync(current, backup)');
  assert.ok(stopIdx > 0 && extractIdx > stopIdx, 'install.ps1 must stop existing worker processes before renaming runtime\\current');
});
