import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildCopilotWorkerRelease } from '../scripts/build-release.mjs';

const script = fileURLToPath(new URL('../scripts/install-linux-systemd.sh', import.meta.url));
const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : 'bash';
const run = promisify(execFile);
const hasBash = spawnSync(bash, ['--version'], { stdio: 'ignore' }).status === 0;

test('Linux installer uses LF line endings even in a Windows checkout', async () => {
  assert.doesNotMatch(await readFile(script, 'utf8'), /\r/);
});

test('Linux installer has valid Bash syntax and renders distinct units without changing the home directory', {
  skip: !hasBash && 'Bash is unavailable',
}, async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'wah-systemd-preview-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, 'config') };
  const args = [script, '--node-bin', '/usr/bin/env', '--dsh-bin', '/usr/bin/env', '--dry-run'];
  await run(bash, ['-n', script], { env });
  const { stdout } = await run(bash, [...args, '--with-dsh', '--start-now'], { env });
  assert.match(stdout, /# web-agent-hub-copilot-worker\.service[\s\S]*EnvironmentFile=%h\/\.web-agent-hub\/copilot-worker\.env/);
  assert.match(stdout, /ExecStart=:"\/usr\/bin\/env" "%h\/\.web-agent-hub\/copilot-worker\/adapters\/copilot-worker\/src\/supervisor\.mjs"/);
  assert.match(stdout, /# web-agent-hub-dsh\.service[\s\S]*EnvironmentFile=%h\/\.web-agent-hub\/dsh\.env/);
  assert.match(stdout, /ExecStart=:"\/usr\/bin\/env" --profile web --no-open --host 127\.0\.0\.1 --port 0/);
  const dshOnly = await run(bash, [...args, '--dsh-only'], { env });
  assert.match(dshOnly.stdout, /# web-agent-hub-dsh\.service/);
  assert.doesNotMatch(dshOnly.stdout, /copilot-worker/);
  assert.equal(existsSync(path.join(home, '.web-agent-hub')), false);
  assert.equal(existsSync(env.XDG_CONFIG_HOME), false);
});

test('manual installation refuses paired services before touching their configuration', {
  skip: (!hasBash || process.getuid?.() === 0) && 'Requires Bash and a non-root service user',
}, async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'wah-systemd-paired-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bashHome = process.platform === 'win32'
    ? (await run(bash, ['-c', 'cygpath -u "$1"', 'bash', home])).stdout.trim()
    : home;
  const state = path.join(home, '.web-agent-hub');
  const unitDir = path.join(home, '.config', 'systemd', 'user');
  await mkdir(state);
  await mkdir(unitDir, { recursive: true });
  const env = { ...process.env, HOME: bashHome, XDG_CONFIG_HOME: `${bashHome}/config`, OSTYPE: 'linux-gnu' };
  const pairedCopilotEnv = path.join(state, 'worker.env');
  await writeFile(pairedCopilotEnv, 'COPILOT_HUB_HOST_TOKEN=fixture-secret\n');
  await assert.rejects(run(bash, [script, '--hub-url', 'https://hub.example', '--node-bin', '/usr/bin/false'], { env }),
    /Copilot Worker is managed by the Hub pairing installer/);
  assert.equal(existsSync(path.join(state, 'copilot-worker.env')), false);

  const pairedDshUnit = path.join(unitDir, 'web-agent-hub-dsh.service');
  const contents = '[Service]\nEnvironmentFile=%h/.web-agent-hub/dsh-worker.env\n';
  await writeFile(pairedDshUnit, contents);
  await assert.rejects(run(bash, [script, '--dsh-only', '--node-bin', '/usr/bin/false', '--dsh-bin', '/usr/bin/false'], { env }),
    /Refusing to overwrite an existing web-agent-hub-dsh\.service/);
  assert.equal(await readFile(pairedDshUnit, 'utf8'), contents);
  assert.equal(existsSync(path.join(state, 'dsh.env')), false);
});

test('Linux installer rejects a mismatched bundle before publishing and registers a verified bootstrap', {
  skip: (process.platform !== 'linux' || process.getuid() === 0) && 'Requires a Linux service user',
}, async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'wah-systemd-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const outDir = path.join(home, 'release');
  const manifest = buildCopilotWorkerRelease({ outDir, commit: 'fixture', builtAt: 'fixture' });
  const expected = await readFile(path.join(outDir, 'bundle.bin'));
  let bundle = Buffer.from(expected);
  bundle[0] ^= 1;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/releases/copilot-worker/manifest.json') res.end(JSON.stringify(manifest));
    else if (req.url === manifest.bundlePath) res.end(bundle);
    else { res.statusCode = 404; res.end(); }
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const tools = path.join(home, 'tool bin%');
  const state = path.join(home, '.web-agent-hub');
  const calls = path.join(home, 'service-calls');
  const config = path.join(home, 'config');
  await mkdir(tools);
  await mkdir(state);
  const command = (name, content) => writeFile(path.join(tools, name), `#!/bin/bash\n${content}\n`, { mode: 0o700 });
  await command('node', 'if [[ $1 = --version ]]; then echo "${NODE_FIXTURE_VERSION:-v24.22.3}"; else exec "$NODE_FIXTURE" "$@"; fi');
  await command('systemctl', 'printf "%s\\n" "$*" >> "$SERVICE_CALLS"');
  await command('loginctl', '[[ $* = "show-user fixture -p Linger" ]] || exit 1; echo Linger=no');
  await command('dsh', 'exit 0');
  const secret = 'COPILOT_HUB_HOST_TOKEN=fixture-not-for-logs\n';
  const envFile = path.join(state, 'copilot-worker.env');
  await writeFile(envFile, secret, { mode: 0o644 });
  await writeFile(path.join(state, 'dsh.env'), 'DSH_HUB_HOST_TOKEN=fixture-dsh\n', { mode: 0o644 });
  const env = { ...process.env, HOME: home, USER: 'fixture', XDG_CONFIG_HOME: config, NODE_FIXTURE: process.execPath,
    SERVICE_CALLS: calls, PATH: `${tools}:${process.env.PATH}` };
  const args = [script, '--hub-url', `http://127.0.0.1:${server.address().port}`, '--with-dsh', '--start-now'];
  await assert.rejects(run(bash, args, { env: { ...env, NODE_FIXTURE_VERSION: 'v24.22.2' } }), /Node 24 LTS.*\^24\.22\.3/);
  assert.deepEqual(requests, []);
  await assert.rejects(run(bash, args, { env }), /Copilot bundle size or SHA-256 mismatch/);
  assert.equal(existsSync(path.join(state, 'copilot-worker')), false);
  assert.equal(existsSync(path.join(config, 'systemd')), false);

  bundle = expected;
  const { stderr, stdout } = await run(bash, args, { env });
  assert.match(stderr, /sudo loginctl enable-linger "\$USER"/);
  assert.doesNotMatch(stdout + stderr, /fixture-(not-for-logs|dsh)/);
  assert.equal(await readFile(envFile, 'utf8'), secret);
  assert.equal((await stat(envFile)).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(state, 'dsh.env'))).mode & 0o777, 0o600);
  assert.equal(await readFile(path.join(state, 'copilot-worker', manifest.supervisorEntry), 'utf8'),
    await readFile(new URL('../src/supervisor.mjs', import.meta.url), 'utf8'));
  const unit = await readFile(path.join(config, 'systemd', 'user', 'web-agent-hub-copilot-worker.service'), 'utf8');
  assert.match(unit, /ExecStart=:"[^"]+tool bin%%\/node"/);
  assert.match(await readFile(calls, 'utf8'), /--user daemon-reload\n--user enable --now web-agent-hub-copilot-worker\.service web-agent-hub-dsh\.service\n$/);
  assert.deepEqual(requests, ['/releases/copilot-worker/manifest.json', manifest.bundlePath,
    '/releases/copilot-worker/manifest.json', manifest.bundlePath]);
});
