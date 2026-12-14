import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const sha = /^[0-9a-f]{40}$/;
const regularDocChange = /^:(?:000000|100644) 100644 (?:[0-9a-f]{40} ){2}[AM]$/;
const instructionDoc = /(?:^|\/)(?:agents|claude|gemini|skill|copilot|copilot-instructions|setup_by_agent)\.md$|\.(?:instructions|prompt|agent|chatmode)\.md$/;
const githubTemplate = /(?:^|\/)(?:pull_request|issue)_template(?:\/|\.md$)/;
// Deployment-boundary test inputs and the runbook linked by agent setup.
const operationalDocs = new Set(['readme.md', 'docs/deployment.md', 'docs/agent-onboarding.md']);

export function isDocsDiff(raw) {
  if (typeof raw !== 'string') return false;
  const fields = raw.split('\0');
  if (fields.pop() !== '' || fields.length === 0 || fields.length % 2 !== 0) return false;
  for (let i = 0; i < fields.length; i += 2) {
    const file = fields[i + 1].toLowerCase();
    // Hidden paths, test inputs, instructions, and templates are not exempt documentation.
    if (!regularDocChange.test(fields[i]) || /[\\\p{Cc}\uFFFD]/u.test(file)
      || /(?:^|\/)\./.test(file) || /^scripts\/(?:test|ux-probe)\//.test(file)
      || instructionDoc.test(file) || githubTemplate.test(file) || operationalDocs.has(file)
      || !(file.endsWith('.md') || /^docs\/.+\.(?:markdown|rst|adoc)$/.test(file))) return false;
  }
  return true;
}

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  return !result.error && result.status === 0 && !result.stderr ? result.stdout : null;
}

function readDiff(...revs) {
  // No rename detection: even an unrecognized rename has a deletion, which prevents the exemption.
  return git('diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--ignore-submodules=none',
    ...revs, '--');
}

function classify({ GITHUB_EVENT_NAME: event, PR_BASE_SHA: base, PR_HEAD_SHA: head }) {
  if (event !== 'pull_request') return 'not a pull request';
  if (!sha.test(base) || !sha.test(head)) return 'missing or invalid PR commit SHA';
  if (git('rev-parse', '--is-shallow-repository', 'HEAD^1', 'HEAD^2')?.trim().replaceAll('\r\n', '\n')
    !== `false\n${base}\n${head}`) {
    return 'checkout does not contain the expected PR merge parents and history';
  }
  const pr = readDiff(`${base}...${head}`);
  if (pr === null) return 'could not read a complete PR diff';
  if (!isDocsDiff(pr)) return 'PR diff is empty or not strictly documentation';

  // A base-side rename can move a PR edit to a different path in the merged checkout.
  const merged = readDiff(base, 'HEAD');
  if (merged === null) return 'could not read a complete merged checkout diff';
  return isDocsDiff(merged) ? null : 'merged checkout diff is empty or not strictly documentation';
}

if (!process.argv[1] || import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reason = classify(process.env);
  if (reason) {
    console.log(`Running browser shards: ${reason}.`);
    process.exitCode = 1;
  } else {
    console.log('Docs-only PR: skipping Playwright setup and tests.');
  }
}
