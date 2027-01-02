import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSanitizedChildEnv, execDiagnosticFile, redactDiagnosticText } from '../readonlyDiagnostics.mjs';

export const GIT_READONLY_TOOL_NAME = 'git_readonly';

const FIELDS = {
  log: ['limit', 'grep', 'ref', 'path'],
  show: ['ref', 'statOnly', 'path'],
  status: [],
  diff_stat: ['baseRef', 'headRef', 'path'],
  blame: ['ref', 'path', 'startLine', 'endLine'],
};
const REF = /^[a-zA-Z0-9][a-zA-Z0-9._/~^@-]{0,119}$/;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : os.devNull;
const GIT_OPTIONS = [
  '--no-pager', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${NULL_DEVICE}`,
  '-c', 'log.showSignature=false', '-c', 'diff.autoRefreshIndex=false', '-c', 'diff.submodule=short',
];
const DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv'];

function validRef(value, range = false) {
  if (typeof value !== 'string') return false;
  const parts = range ? value.split(/\.{2,3}/) : [value];
  return parts.length <= 2 && parts.every((part) => REF.test(part) && !part.includes('..') && !part.endsWith('.'));
}

function validate(args) {
  if (!args || typeof args.action !== 'string' || !Object.hasOwn(FIELDS, args.action)) return 'Unsupported Git action.';
  const { action, ref, baseRef, headRef, limit, grep, statOnly, startLine, endLine } = args;
  if (Object.keys(args).some((key) => key !== 'action' && !FIELDS[action].includes(key))) return 'Unexpected Git argument.';
  if ((action === 'show' || ref !== undefined) && !validRef(ref, action === 'log')) return 'Invalid ref.';
  if (action === 'diff_stat' && (!validRef(baseRef, headRef === undefined)
    || (headRef !== undefined && !validRef(headRef)))) return 'Invalid diff refs.';
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 30)) return 'limit must be 1..30.';
  if (grep !== undefined && (typeof grep !== 'string' || grep.length > 120 || CONTROL.test(grep))) return 'Invalid literal grep.';
  if (statOnly !== undefined && typeof statOnly !== 'boolean') return 'statOnly must be boolean.';
  if (action === 'blame' && (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)
    || startLine < 1 || endLine < startLine || endLine - startLine >= 120 || endLine > 2147483647)) {
    return 'Blame requires a positive startLine..endLine range of at most 120 lines.';
  }
  const file = args.path;
  if (action === 'blame' || file !== undefined) {
    if (typeof file !== 'string' || !file.trim() || /^[-\\/]/.test(file) || file.includes(':')
      || CONTROL.test(file) || file.split(/[\\/]/).includes('..')) return 'Invalid relative path.';
  }
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// Historical paths need not exist. Check each existing prefix, including junctions.
function containedPath(root, target) {
  if (!inside(root, target)) return false;
  let current = root;
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    if (!fs.lstatSync(current, { throwIfNoEntry: false })) break;
    if (!inside(root, fs.realpathSync(current))) return false;
  }
  return true;
}

function gitArgs({ action, ref, baseRef, headRef, grep, limit = 10, statOnly, startLine, endLine }, file) {
  const paths = file ? ['--', file] : ['--'];
  const revision = ref ? [ref] : [];
  switch (action) {
    case 'log':
      return ['log', '--no-color', '--date=iso-strict', '--format=%H%x09%ad%x09%an%x09%s', '-n', String(limit),
        ...DIFF_OPTIONS, ...(grep === undefined ? [] : ['--fixed-strings', `--grep=${grep}`]), ...revision, ...paths];
    case 'show':
      // Plain `git show <blob>` ignores the workspace pathspec.
      return ['show', '--no-color', '--stat', ...(statOnly ? [] : ['--patch']), '--format=fuller', ...DIFF_OPTIONS, `${ref}^{commit}`, ...paths];
    case 'status':
      return ['status', '--short', '--branch', '--ignore-submodules=all', ...paths];
    case 'diff_stat':
      return ['diff', '--no-color', '--stat', ...DIFF_OPTIONS, '--ignore-submodules=all',
        baseRef, ...(headRef ? [headRef] : []), ...paths];
    case 'blame':
      return ['blame', '--line-porcelain', '--no-textconv', '-L', `${startLine},${endLine}`, ...revision, ...paths];
  }
}

const failure = (code, error) => ({ ok: false, code, error });

export async function executeGitReadonly(args, { workspaceDir, execFileImpl = execDiagnosticFile } = {}) {
  args = { ...args };
  const invalid = validate(args);
  if (invalid) return failure('INVALID_ARGUMENT', invalid);
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) return failure('INVALID_WORKSPACE', 'Missing workspace.');
  let cwd;
  try {
    cwd = fs.realpathSync(workspaceDir);
    if (!fs.statSync(cwd).isDirectory()) return failure('INVALID_WORKSPACE', 'Not a workspace directory.');
  } catch (err) {
    return failure('INVALID_WORKSPACE', `Workspace unavailable (${err.code}).`);
  }
  const env = {
    ...buildSanitizedChildEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: NULL_DEVICE,
  };
  const run = async (argv) => {
    const opts = { cwd, shell: false, env, timeout: 5000, maxBuffer: 256 * 1024 };
    try {
      return await execFileImpl('git', [...GIT_OPTIONS, ...argv], opts);
    } catch (err) {
      return { ok: false, stdout: err.stdout, stderr: err.stderr, timedOut: err.killed, errorCode: err.code };
    }
  };
  const probe = await run(['rev-parse', '--show-toplevel']);
  if (probe.ok === false) return gitFailure(probe, 'Workspace is not a readable Git worktree.');
  let file = args.path;
  try {
    const root = fs.realpathSync(probe.stdout.replace(/\r?\n$/, ''));
    if (!inside(root, cwd)) return failure('INVALID_WORKSPACE', 'Workspace is outside the Git worktree.');
    if (file) {
      const target = path.resolve(root, file.replaceAll('\\', '/'));
      if (!containedPath(cwd, target)) {
        return failure('INVALID_PATH', 'Path escapes the workspace.');
      }
      file = path.relative(cwd, target).split(path.sep).join('/') || '.';
    } else if (path.relative(root, cwd)) {
      file = '.';
    }
  } catch (err) {
    return failure('INVALID_PATH', `Cannot verify workspace path (${err.code}).`);
  }
  // Worktree comparisons can invoke configured clean/process filters even without textconv.
  if (args.action === 'status' || args.action === 'diff_stat' || args.action === 'blame') {
    const config = await run(['config', '--null', '--name-only', '--list']);
    if (config.ok === false) return gitFailure(config, 'Cannot check Git filter configuration.');
    if (config.stdout.split('\0').some((key) => /^filter\..*\.(clean|process)$/i.test(key))) {
      return failure('UNSAFE_FILTER', 'External Git filters are not supported for worktree reads.');
    }
  }
  const result = await run(gitArgs(args, file));
  if (result.ok === false) return gitFailure(result, 'Git inspection failed.');
  return { ok: true, action: args.action, ...redactedStreams(result) };
}

function redactedStreams({ stdout, stderr }) {
  return { stdout: redactDiagnosticText(stdout, 6000), stderr: redactDiagnosticText(stderr, 6000) };
}

function gitFailure(result, message) {
  const error = result.errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Git output exceeded 256 KiB.'
    : result.timedOut ? 'Git inspection timed out.'
    : result.errorCode === 'ENOENT' ? 'Git is unavailable.' : message;
  return { ...failure('GIT_FAILED', error), ...redactedStreams(result) };
}

export function buildGitReadonlyTool({ workspaceDir, onTool } = {}) {
  return {
    name: GIT_READONLY_TOOL_NAME,
    description: 'Inspect local Git without a shell. show requires ref; diff_stat requires baseRef; blame requires path and startLine/endLine (1-120 lines). Paths are literal and repo-relative.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: {
        action: { type: 'string', enum: Object.keys(FIELDS) },
        ref: { type: 'string' }, baseRef: { type: 'string' }, headRef: { type: 'string' },
        path: { type: 'string', minLength: 1 }, statOnly: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 },
        grep: { type: 'string', maxLength: 120 },
        startLine: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 1 },
      },
    },
    execute(args) {
      onTool?.('Inspecting local Git history');
      return executeGitReadonly(args, { workspaceDir });
    },
  };
}
