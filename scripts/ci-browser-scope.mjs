#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/i;

const NON_UI_PREFIXES = ['adapters/', 'docs/'];
const NON_UI_EXACT_PATHS = new Set([
  'README.md',
  'AGENTS.md',
  'LICENSE',
  '.gitignore',
  'api/src/lib/hostUpdates.js',
  'api/test/hostUpdates.test.js',
  'scripts/gc-worktrees.mjs',
  'scripts/audit-entropy.mjs',
]);

function normalizeDiffPath(raw) {
  const file = String(raw || '').replaceAll('\\', '/').trim();
  if (!file || file.includes('..') || file.startsWith('/') || file.startsWith('./')) return '';
  return file;
}

export function isBrowserSkipAllowedPath(raw) {
  const file = normalizeDiffPath(raw);
  if (!file) return false;
  return NON_UI_EXACT_PATHS.has(file) || NON_UI_PREFIXES.some((prefix) => file.startsWith(prefix));
}

export function isPureAdaptersDiff(files) {
  if (!Array.isArray(files) || files.length === 0) return false;
  return files.every((raw) => {
    const file = normalizeDiffPath(raw);
    return Boolean(file) && file.startsWith('adapters/');
  });
}

export function isNonUiDiff(files) {
  if (!Array.isArray(files) || files.length === 0) return false;
  return files.every(isBrowserSkipAllowedPath);
}

export function evaluateCiBrowserScope({
  eventName = '',
  baseSha = '',
  git = spawnSync,
  cwd = process.cwd(),
} = {}) {
  if (eventName !== 'pull_request') {
    return { runBrowser: true, reason: `event_${eventName || 'unknown'}` };
  }
  const base = String(baseSha || '').trim();
  if (!SHA_RE.test(base) || /^0+$/.test(base)) {
    return { runBrowser: true, reason: 'missing_base_sha' };
  }
  const diff = git('git', [
    'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none',
    '--name-only', '-z', `${base}...HEAD`, '--',
  ], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (diff?.error || diff?.status !== 0 || typeof diff.stdout !== 'string') {
    return { runBrowser: true, reason: 'diff_unavailable' };
  }
  const files = diff.stdout.split('\0').filter(Boolean);
  if (files.length === 0) {
    return { runBrowser: true, reason: 'empty_diff' };
  }
  if (isPureAdaptersDiff(files)) {
    return { runBrowser: false, reason: 'pure_adapters_pr', files };
  }
  if (isNonUiDiff(files)) {
    return { runBrowser: false, reason: 'non_ui_pr', files };
  }
  return { runBrowser: true, reason: 'non_allowlisted_paths_changed', files };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const decision = evaluateCiBrowserScope({
    eventName: process.env.CI_EVENT_NAME || process.env.GITHUB_EVENT_NAME || '',
    baseSha: process.env.CI_DIFF_BASE_SHA || '',
  });
  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) {
    appendFileSync(outputPath, `run_browser=${decision.runBrowser}\nreason=${decision.reason}\n`);
  }
  console.log(`[ci-browser-scope] run_browser=${decision.runBrowser} reason=${decision.reason}`);
}
