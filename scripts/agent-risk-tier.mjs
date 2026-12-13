#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const policyFile = 'config/human-approval-paths.json';
const requiredPaths = [
  policyFile, 'scripts/agent-risk-tier.mjs', '.github/workflows/ci.yml', '.github/workflows/deploy-swa.yml',
];
const requiredKeywords = ['permissions:', 'secrets.', 'pull_request_target'];
const workflowPath = (file) => file.startsWith('.github/workflows/');
const lowRiskPath = (file) => !workflowPath(file) && (
  file.endsWith('.md') || file.startsWith('docs/') || /^web\/[^/]+\.test\.[cm]?js$/u.test(file)
  || /^(?:(?:api|scripts)\/test|adapters\/[^/]+\/test)\//u.test(file)
);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function normalizePath(file) {
  if (typeof file !== 'string' || /[\u0000-\u001f\u007f:]/u.test(file)) throw new Error('Invalid repository path.');
  const raw = file.replaceAll('\\', '/');
  if (raw.startsWith('/') || raw.endsWith('/') || raw.split('/').includes('..')) {
    throw new Error('Expected a repository-relative file path, not an absolute path, directory or traversal.');
  }
  const normalized = raw.split('/').filter((part) => part && part !== '.').join('/');
  if (!normalized.trim()) throw new Error('Empty repository path.');
  return normalized;
}

function parsePolicy(text) {
  return validatePolicy(JSON.parse(text));
}

function validatePolicy(policy) {
  if (policy?.schema_version !== 1 || policy.policy !== 'opt-in' || !object(policy.groups)) {
    throw new Error('Expected schema_version 1 and an opt-in policy with groups.');
  }
  for (const [name, group] of Object.entries(policy.groups)) {
    if (!object(group) || !Array.isArray(group.exact_paths) || !Array.isArray(group.prefixes)) {
      throw new Error(`Invalid approval group: ${name}.`);
    }
    if (group.exact_paths.some((file) => normalizePath(file) !== file)
      || group.prefixes.some((prefix) => typeof prefix !== 'string' || !prefix.endsWith('/')
        || `${normalizePath(prefix.slice(0, -1))}/` !== prefix)) {
      throw new Error(`Noncanonical path in approval group: ${name}.`);
    }
  }
  if (!Object.hasOwn(policy.groups, 'approval_policy_self') || !Object.hasOwn(policy.groups, 'owner_protected')
    || !requiredPaths.every((file) => policy.groups.approval_policy_self.exact_paths.includes(file))) {
    throw new Error('Missing required self-protected paths or owner_protected group.');
  }
  const keywords = policy.dynamic_escalations?.workflow_secret_or_permission_keywords;
  if (!Array.isArray(keywords) || keywords.some((keyword) => typeof keyword !== 'string' || !keyword.trim()
    || /[\r\n]/u.test(keyword)) || !requiredKeywords.every((keyword) => keywords.includes(keyword))) {
    throw new Error('Missing or invalid workflow escalation keywords.');
  }
  return policy;
}

export function loadHumanApprovalPolicy(repoRoot = process.cwd()) {
  try {
    const file = path.join(repoRoot, policyFile);
    if (!lstatSync(file).isFile()) throw new Error('Expected a regular policy file.');
    return parsePolicy(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid ${policyFile}: ${error.message}`, { cause: error });
  }
}

export function classifyRiskTier({
  files, policy = loadHumanApprovalPolicy(), basePolicy, addedLinesByPath = {},
} = {}) {
  const policies = [validatePolicy(policy), ...(basePolicy ? [validatePolicy(basePolicy)] : [])];
  if (!Array.isArray(files) || !object(addedLinesByPath)) throw new Error('Expected a file list and an optional workflow diff map.');
  const paths = [...new Set(files.map(normalizePath))].sort();
  const matchedPaths = new Set();
  const matchedGroups = new Set();
  const dynamicTriggers = [];
  const keywords = [...new Set(policies.flatMap((p) => p.dynamic_escalations.workflow_secret_or_permission_keywords))].sort();
  for (const file of paths) {
    for (const p of policies) {
      for (const [name, { exact_paths, prefixes }] of Object.entries(p.groups)) {
        if (exact_paths.includes(file) || prefixes.some((prefix) => file.startsWith(prefix))) {
          matchedPaths.add(file);
          matchedGroups.add(name);
        }
      }
    }
    if (!workflowPath(file)) continue;
    const lines = Object.hasOwn(addedLinesByPath, file) ? addedLinesByPath[file] : null;
    if (!Array.isArray(lines) || lines.some((line) => typeof line !== 'string')) {
      if (matchedPaths.has(file)) continue;
      throw new Error(`Workflow diff required for ${file}; supply --base.`);
    }
    for (const keyword of keywords) {
      if (lines.some((line) => line.includes(keyword))) {
        matchedPaths.add(file);
        dynamicTriggers.push({ path: file, keyword });
      }
    }
  }
  const requiresHumanApproval = matchedPaths.size > 0;
  const tier = requiresHumanApproval ? 'L3' : paths.every(lowRiskPath) ? 'L1' : 'L2';
  return {
    tier, requiresHumanApproval,
    reasons: requiresHumanApproval
      ? [...(matchedGroups.size ? ['Matched Opt-In approval paths.'] : []),
        ...(dynamicTriggers.length ? ['Matched workflow approval keywords in added lines.'] : [])]
      : [tier === 'L1' ? 'Only documentation/tests or no changes.' : 'Unprotected implementation or configuration changes.'],
    matchedPaths: [...matchedPaths].sort(), matchedGroups: [...matchedGroups].sort(), dynamicTriggers,
  };
}

function changesSince(base, cwd) {
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (git('rev-parse', '--show-prefix').trim()) throw new Error('Run --base from the repository root.');
  const ref = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
  const head = git('rev-parse', '--verify', 'HEAD').trim();
  const mergeBase = git('merge-base', ref, head).trim();
  const diffArgs = ['--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'];
  const files = git('diff', ...diffArgs, '--name-only', '-z', mergeBase, head, '--').split('\0').filter(Boolean);
  const addedLinesByPath = Object.create(null);
  for (const file of files.filter(workflowPath)) {
    const patch = git('--literal-pathspecs', 'diff', ...diffArgs, '--no-color', '--text', '-U0',
      '--output-indicator-new=+', mergeBase, head, '--', file);
    let inHunk = false;
    addedLinesByPath[file] = patch.split('\n').flatMap((line) => {
      if (line.startsWith('@@ ')) inHunk = true;
      return inHunk && line.startsWith('+') ? [line.slice(1)] : [];
    });
  }
  const basePolicy = git('ls-tree', '--name-only', mergeBase, '--', policyFile).trim()
    ? parsePolicy(git('show', `${mergeBase}:${policyFile}`)) : undefined;
  const policy = parsePolicy(git('show', `${head}:${policyFile}`));
  return { files, addedLinesByPath, policy, basePolicy };
}

function main() {
  const { values } = parseArgs({
    options: { files: { type: 'string' }, base: { type: 'string' }, json: { type: 'boolean' } },
  });
  if ((values.files === undefined) === (values.base === undefined) || values.base === '') {
    throw new Error('Use exactly one of --files a,b or --base <ref>.');
  }
  const cwd = process.cwd();
  const changes = values.base
    ? changesSince(values.base, cwd)
    : { files: values.files.split(','), policy: loadHumanApprovalPolicy(cwd) };
  const result = classifyRiskTier(changes);
  console.log(values.json ? JSON.stringify(result) : `${result.tier}: ${result.reasons.join(' ')}${
    result.matchedPaths.length ? ` (${result.matchedPaths.join(', ')})` : ''}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`[agent-risk-tier] Classification failed; do not merge: ${error.message}`);
    process.exitCode = 1;
  }
}
