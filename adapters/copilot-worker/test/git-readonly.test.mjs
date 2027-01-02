import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
import { executeGitReadonly } from '../../shared/bridge/git-readonly.mjs';
import { resolveBackgroundResearchAsk } from '../../shared/bridge/voice-background-research.mjs';
import { isPermissionAllowedUnderLocalEditPolicy, isToolAllowedUnderLocalEditPolicy, toolPolicyPrompt } from '../../shared/policy.mjs';

const file = 'sample file.txt';
const marker = 'synthetic-fixture-value';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-git-readonly-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceDir = path.join(root, 'repo');
  fs.mkdirSync(workspaceDir);
  const git = (...args) => execFileSync('git', [
    '--no-pager', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: workspaceDir, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(workspaceDir, file), 'first\n');
  git('add', '--', file);
  git('commit', '-qm', 'initial');
  fs.appendFileSync(path.join(workspaceDir, file), `TOKEN=${marker}\nthird\n`);
  git('commit', '-qam', `literal [.*] password=${marker}`);
  return { root, workspaceDir, git };
}

test('git_readonly runs five bounded actions on a real worktree and redacts history and patches', async (t) => {
  const { workspaceDir, git } = fixture(t);
  const head = git('rev-parse', 'HEAD');
  const run = async (args) => {
    const result = await executeGitReadonly(args, { workspaceDir });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(!JSON.stringify(result).includes(marker));
    return result.stdout;
  };
  const log = await run({ action: 'log', grep: '[.*]', path: file });
  assert.equal(log.trim().split('\n').length, 1);
  assert.ok(log.startsWith(`${head}\t`));
  assert.match(log, /literal .*password=\[REDACTED\]/);
  assert.doesNotMatch(await run({ action: 'log', limit: 1 }), /initial/);
  assert.match(await run({ action: 'log', ref: 'HEAD~1..HEAD' }), /literal/);
  assert.match(await run({ action: 'show', ref: head, path: file }), /\+TOKEN=\[REDACTED\]/);
  const stat = await run({ action: 'show', ref: 'HEAD', statOnly: true });
  assert.match(stat, /sample file\.txt/);
  assert.doesNotMatch(stat, /diff --git/);
  assert.match(await run({ action: 'diff_stat', baseRef: 'HEAD^', headRef: 'HEAD', path: file }), /2 insertions/);
  assert.match(await run({ action: 'diff_stat', baseRef: 'HEAD~1...HEAD' }), /sample file\.txt/);
  const blame = await run({ action: 'blame', ref: 'HEAD', path: file, startLine: 2, endLine: 2 });
  assert.ok(blame.startsWith(`${head} 2 2`));
  assert.match(blame, /\tTOKEN=\[REDACTED\]/);
  assert.doesNotMatch(blame, /\t(first|third)/);
  fs.unlinkSync(path.join(workspaceDir, file));
  assert.match(await run({ action: 'status' }), /^## .*\r?\n D .*sample file\.txt/);
  assert.match(await run({ action: 'diff_stat', baseRef: 'HEAD' }), /3 deletions/);
  assert.match(await run({ action: 'log', path: file }), /initial/);
});

test('git_readonly rejects unknown fields, option injection, unsafe refs, paths and unbounded input before Git', async (t) => {
  const { workspaceDir } = fixture(t);
  const blame = { action: 'blame', path: file, startLine: 1, endLine: 1 };
  const unc = ['', '', 'example.invalid', 'share'].join(path.win32.sep);
  let calls = 0;
  const execFileImpl = async () => { calls++; return { stdout: '' }; };
  for (const args of [
    null, {}, { action: 'push' }, { action: 'status', args: ['-c'] }, { action: 'status', path: file },
    { action: 'show' }, { action: 'show', ref: 'HEAD', statOnly: 'false' }, { action: 'diff_stat' },
    { action: 'diff_stat', baseRef: '--upload-pack=x' }, { action: 'diff_stat', baseRef: 'HEAD', headRef: '-c' },
    { action: 'show', ref: 'A..B' }, { ...blame, ref: 'A...B' },
    ...['--exec=x', '--upload-pack=x', 'A..-c', '..B', 'A..', 'a....b', 'a..b..c', 'HEAD:path',
      'HEAD@{1}', 'x y', 'x\n', 'x\0', 'a'.repeat(121), 1].map((ref) => ({ action: 'log', ref })),
    ...['', '-p', '../../etc/passwd', '..\\file', '/root', unc, 'C:relative', ':(top)file',
      'file\0', 'file\n', 1].map((path) => ({ action: 'log', path })),
    ...['x\n', '\x7f', 'x'.repeat(121), 1].map((grep) => ({ action: 'log', grep })),
    ...[0, 31, 1.5, '1'].map((limit) => ({ action: 'log', limit })),
    { action: 'blame', path: file }, { ...blame, startLine: 0 }, { ...blame, startLine: 2 },
    { ...blame, endLine: 121 }, { ...blame, endLine: 1.5 }, { ...blame, path: undefined },
  ]) {
    const result = await executeGitReadonly(args, { workspaceDir, execFileImpl });
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.ok(result.error);
  }
  assert.equal(calls, 0);
});

test('git_readonly rejects non-repositories, missing workspaces and symlinks to outside paths', async (t) => {
  const { root, workspaceDir } = fixture(t);
  for (const dir of ['', root, path.join(root, 'missing'), path.join(workspaceDir, file)]) {
    assert.equal((await executeGitReadonly({ action: 'status' }, { workspaceDir: dir })).ok, false);
  }
  fs.symlinkSync(root, path.join(workspaceDir, 'outside'), 'junction');
  const result = await executeGitReadonly({ action: 'log', path: 'outside/deleted' }, { workspaceDir });
  assert.equal(result.ok, false);
  assert.match(result.error, /path|workspace/i);
});

test('git_readonly confines nested workspaces, including implicit paths and non-commit objects', async (t) => {
  const { workspaceDir: repo, git } = fixture(t);
  const workspaceDir = path.join(repo, 'inside');
  fs.mkdirSync(workspaceDir);
  fs.writeFileSync(path.join(workspaceDir, 'new.txt'), 'inside\n');
  git('add', 'inside');
  git('commit', '-qm', 'nested change');
  const run = (args) => executeGitReadonly(args, { workspaceDir });
  const log = await run({ action: 'log' });
  assert.match(log.stdout, /nested change/);
  assert.doesNotMatch(log.stdout, /initial/);
  assert.match((await run({ action: 'show', ref: 'HEAD', path: 'inside/new.txt' })).stdout, /\+inside/);
  assert.equal((await run({ action: 'log', path: file })).ok, false);
  const blob = git('rev-parse', `HEAD:${file}`);
  assert.equal((await run({ action: 'show', ref: blob })).ok, false);
});

test('git_readonly refuses configured worktree filters and never runs a configured text converter', async (t) => {
  const { workspaceDir, git } = fixture(t);
  fs.writeFileSync(path.join(workspaceDir, '.gitattributes'), '*.txt diff=fixture filter=fixture\n');
  git('config', 'diff.fixture.textconv', 'unavailable-converter');
  git('config', 'filter.fixture.process', 'unavailable-filter');
  const show = await executeGitReadonly({ action: 'show', ref: 'HEAD' }, { workspaceDir });
  assert.match(show.stdout, /\+third/);
  for (const args of [{ action: 'status' }, { action: 'diff_stat', baseRef: 'HEAD' },
    { action: 'blame', path: file, startLine: 1, endLine: 1 }]) {
    assert.equal((await executeGitReadonly(args, { workspaceDir })).code, 'UNSAFE_FILTER');
  }
});

test('git_readonly fixes execution options and argument boundaries, and bounds both error streams', async (t) => {
  const { workspaceDir } = fixture(t);
  const calls = [];
  const execFileImpl = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (!args.includes('log')) return promisify(execFile)(bin, args, opts);
    const text = `TOKEN=${marker}\n${'x'.repeat(7000)}`;
    throw Object.assign(new Error(marker), { stdout: text, stderr: text, code: 1 });
  };
  const grep = '--exec=not-an-option';
  const result = await executeGitReadonly({ action: 'log', path: file, grep }, { workspaceDir, execFileImpl });
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes(marker));
  for (const text of [result.stdout, result.stderr]) {
    assert.match(text, /\[REDACTED\]/);
    assert.match(text, /\[truncated\]$/);
    assert.ok(text.length < 6050);
  }
  for (const { bin, args, opts } of calls) {
    assert.equal(bin, 'git');
    assert.equal(args[0], '--no-pager');
    assert.equal(opts.shell, false);
    assert.equal(opts.cwd, fs.realpathSync(workspaceDir));
    assert.equal(opts.timeout, 5000);
    assert.equal(opts.maxBuffer, 256 * 1024);
    assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(opts.env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(opts.env.GIT_DIR, undefined);
    assert.equal(opts.env.GH_TOKEN, undefined);
  }
  const { args } = calls.at(-1);
  assert.deepEqual(args.slice(-2), ['--', file]);
  assert.ok(args.includes('--literal-pathspecs'));
  assert.ok(args.includes('--fixed-strings') && args.indexOf('--fixed-strings') < args.indexOf(`--grep=${grep}`));
  assert.equal(args[args.indexOf('-n') + 1], '10');
});

test('git_readonly is a registered local tool, not a shell, MCP grant or no-tools exception', () => {
  const name = 'git_readonly';
  for (const mode of ['readonly', 'orchestrate_only']) {
    assert.ok(isToolAllowedUnderLocalEditPolicy(name, mode));
    const request = { kind: 'custom-tool', toolName: name, registeredHubTool: true };
    assert.ok(isPermissionAllowedUnderLocalEditPolicy(request, mode));
    for (const overrides of [{ kind: 'mcp', serverName: 'remote', readOnly: true }, { readOnly: false },
      { registeredHubTool: false }, { requestSandboxBypass: true }, { managedApprovalRequired: true }]) {
      assert.equal(isPermissionAllowedUnderLocalEditPolicy({ ...request, ...overrides }, mode), false);
    }
    for (const unsafe of ['bash', 'shell', 'powershell', 'git', 'gh', 'edit', 'write', 'apply_patch']) {
      assert.equal(isToolAllowedUnderLocalEditPolicy(unsafe, mode), false);
      assert.equal(isPermissionAllowedUnderLocalEditPolicy({ ...request, toolName: unsafe }, mode), false);
    }
  }
  const hasGit = (tools) => tools.some((spec) => spec.name === name);
  const workspaceDir = process.cwd();
  for (const opts of [{ workspaceDir: ' ' }, { workspaceDir, executionMode: 'no_tools' }]) {
    assert.equal(hasGit(buildOrdinaryDirectChatTools({}, opts)), false);
  }
  const bg = resolveBackgroundResearchAsk({}, { runId: 'vbr_test', payload: { purpose: 'voice_background_research' } });
  assert.equal(hasGit(bg.buildExtraTools(null, 's')), false);
  assert.ok(hasGit(bg.buildExtraTools(null, 's', workspaceDir)));
  assert.doesNotMatch(toolPolicyPrompt({ executionMode: 'readonly' }), /git_readonly/);
  assert.doesNotMatch(toolPolicyPrompt({ executionMode: 'no_tools', gitReadonlyAvailable: true }), /git_readonly/);
});
