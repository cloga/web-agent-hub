import fs from 'node:fs';
import path from 'node:path';

const TEST_FILE_RE = /(?:\.test|\.spec)\.(?:m?js|cjs|ts)$/i;
const SOURCE_FILE_RE = /\.(?:m?js|cjs|js|ts)$/i;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.release-build', 'vendor']);
const FORBIDDEN_HOST_TOKEN_RE = /\bx-host-token\b/i;
const STATIC_RELEASE_LIST_RE = /\bconst\s+([A-Z0-9_]*(?:INCLUDE_FILES|BUNDLE_FILES|RELEASE_FILES))\s*=\s*(?:Object\.freeze\s*\(\s*)?\[([\s\S]*?)\]\s*\)?\s*;?/g;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsAdapterPath(text, adapterRelDir) {
  const re = new RegExp(`(?:^|[\\s'"=\`(])${escapeRegex(adapterRelDir)}(?:/|[\\s'"\`)]|$)`);
  return re.test(text);
}

function readIfExists(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
}

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      walkFiles(full, predicate, results);
    } else if (ent.isFile() && predicate(ent.name, full)) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Auto-discovers adapter package directories under `adapters/*` that contain
 * a `package.json` (excluding `adapters/shared`).
 */
export function discoverAdapterPackages(repoRoot) {
  const adaptersRoot = path.join(repoRoot, 'adapters');
  if (!fs.existsSync(adaptersRoot)) return [];
  const discovered = [];
  for (const ent of fs.readdirSync(adaptersRoot, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name === 'shared') continue;
    const pkgPath = path.join(adaptersRoot, ent.name, 'package.json');
    if (fs.existsSync(pkgPath) && fs.lstatSync(pkgPath).isFile()) {
      discovered.push({
        name: ent.name,
        relDir: `adapters/${ent.name}`,
        absDir: path.join(adaptersRoot, ent.name),
      });
    }
  }
  return discovered.sort((a, b) => a.name.localeCompare(b.name));
}

function findMatchingRootTestScripts(scripts, adapterRelDir) {
  const matches = [];
  for (const [key, cmd] of Object.entries(scripts || {})) {
    if (typeof cmd !== 'string') continue;
    if (key !== 'test' && !key.startsWith('test:')) continue;
    if (containsAdapterPath(cmd, adapterRelDir)) {
      matches.push(key);
    }
  }
  return matches;
}

function isAdapterWiredInRootTest(scripts, adapterRelDir) {
  const testCmd = typeof scripts?.test === 'string' ? scripts.test : '';
  if (!testCmd) return { wired: false, scriptNames: [] };
  const matchingScripts = findMatchingRootTestScripts(scripts, adapterRelDir);
  if (containsAdapterPath(testCmd, adapterRelDir)) {
    return { wired: true, scriptNames: matchingScripts };
  }
  const calledScripts = [...testCmd.matchAll(/\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g)].map((m) => m[1]);
  const calledSet = new Set(calledScripts);
  const wired = matchingScripts.some((name) => name !== 'test' && calledSet.has(name));
  return { wired, scriptNames: matchingScripts };
}

function referencesAdapter(text, adapterRelDir, scriptNames, stripKind = 'js') {
  if (!text) return false;
  const clean = stripKind === 'yaml' ? stripYamlComments(text) : stripJsCommentsPreserveLines(text);
  if (containsAdapterPath(clean, `${adapterRelDir}/test`) || containsAdapterPath(clean, adapterRelDir)) {
    return true;
  }
  for (const name of scriptNames) {
    if (name === 'test') continue;
    const escaped = escapeRegex(name);
    const re = new RegExp(`(?:\\bnpm\\s+run\\s+${escaped}(?![a-zA-Z0-9:_-])|['"]${escaped}['"])`);
    if (re.test(clean)) {
      return true;
    }
  }
  return false;
}

function isAdapterCoveredInFastAndCi(repoRoot, adapterRelDir, scriptNames) {
  const verifyFast = readIfExists(path.join(repoRoot, 'scripts', 'verify-fast.mjs'));
  const verifyCiLocal = readIfExists(path.join(repoRoot, 'scripts', 'verify-ci-local.mjs'));
  const ciWorkflow = readIfExists(path.join(repoRoot, '.github', 'workflows', 'ci.yml'));

  const cleanFast = stripJsCommentsPreserveLines(verifyFast);
  const cleanCi = stripYamlComments(ciWorkflow);
  const fastRoutesAdaptersStage = /['"]adapters\/['"]/.test(cleanFast) && /selected\.add\(\s*['"]adapters['"]\s*\)/.test(cleanFast);
  const ciRunsAdaptersStage = /--fast-stages=[^\r\n]*\badapters\b/.test(cleanCi);
  const ciLocalCoversAdapter = referencesAdapter(verifyCiLocal, adapterRelDir, scriptNames, 'js');

  const fastDirect = referencesAdapter(verifyFast, adapterRelDir, scriptNames, 'js');
  const ciDirect = referencesAdapter(ciWorkflow, adapterRelDir, scriptNames, 'yaml');

  const coveredByFast = fastDirect || (fastRoutesAdaptersStage && ciLocalCoversAdapter);
  const coveredByCi = ciDirect || (ciRunsAdaptersStage && ciLocalCoversAdapter);
  return { coveredByFast, coveredByCi };
}

/**
 * Rule A — Adapter CI & Test Coverage Discovery.
 * Auto-discovers every `adapters/*` package with a `package.json` (excluding `adapters/shared`)
 * and enforces test directory presence, root `package.json` `test` wiring, `verify-fast.mjs`,
 * and `.github/workflows/ci.yml` coverage.
 */
export function verifyAdapterTestCoverage(repoRoot, { pendingAdapters = [] } = {}) {
  const pendingSet = new Set(pendingAdapters);
  const adapters = discoverAdapterPackages(repoRoot);
  const pkgPath = path.join(repoRoot, 'package.json');
  const rootPkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : { scripts: {} };
  const scripts = rootPkg.scripts || {};

  const violations = [];
  const pending = [];

  for (const adapter of adapters) {
    const testDir = path.join(adapter.absDir, 'test');
    const testFiles = fs.existsSync(testDir) && fs.lstatSync(testDir).isDirectory()
      ? walkFiles(testDir, (name) => TEST_FILE_RE.test(name))
      : [];
    if (testFiles.length === 0) {
      violations.push(`${adapter.relDir}: missing test/ directory with at least one test file`);
    }

    const { wired, scriptNames } = isAdapterWiredInRootTest(scripts, adapter.relDir);
    const { coveredByFast, coveredByCi } = isAdapterCoveredInFastAndCi(repoRoot, adapter.relDir, scriptNames);
    const missingWiring = [];
    if (!wired) missingWiring.push('root package.json "test" script');
    if (!coveredByFast) missingWiring.push('scripts/verify-fast.mjs (or verify-ci-local.mjs adapters stage)');
    if (!coveredByCi) missingWiring.push('.github/workflows/ci.yml');

    if (missingWiring.length > 0) {
      if (pendingSet.has(adapter.name)) {
        pending.push({ adapter: adapter.name, missing: missingWiring });
      } else {
        violations.push(`${adapter.relDir}: missing coverage in ${missingWiring.join(', ')}`);
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Adapter CI & test coverage guardrail failed:\n  - ${violations.join('\n  - ')}\n`
      + 'Fix: add unit tests under adapters/<name>/test/, wire them into root package.json "test", scripts/verify-fast.mjs (via verify-ci-local.mjs adapters stage), and .github/workflows/ci.yml.',
    );
  }

  return { adapters: adapters.map((a) => a.name), pending };
}

function stripYamlComments(yaml) {
  return yaml
    .split(/\r?\n/)
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
        else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

function hasPrePushGate(yamlBlock) {
  const hasTestStep = /\b(?:npm\s+(?:run\s+test(?::[a-zA-Z0-9_-]+)?|test)|pnpm\s+(?:--dir\s+\S+\s+)?test|node\s+--test|pytest)\b/.test(yamlBlock);
  const hasHealthSmoke = /\/health\b/.test(yamlBlock)
    && /\b(?:curl|wget|fetch|http:\/\/|https:\/\/|docker\s+run)\b/i.test(yamlBlock);
  return hasTestStep || hasHealthSmoke;
}

function parseWorkflowJobs(cleanYaml) {
  const lines = cleanYaml.split('\n');
  const jobsHeaderIdx = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobsHeaderIdx < 0) return new Map();

  const jobs = new Map();
  let jobIndent = -1;
  let currentJob = null;

  for (let i = jobsHeaderIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.search(/\S/);
    if (indent === 0) break;
    if (jobIndent < 0) jobIndent = indent;
    if (indent === jobIndent) {
      const m = /^\s*([a-zA-Z0-9_-]+):\s*$/.exec(line);
      if (m) {
        currentJob = { name: m[1], lines: [] };
        jobs.set(m[1], currentJob);
      } else {
        currentJob = null;
      }
      continue;
    }
    if (currentJob) currentJob.lines.push(line);
  }

  for (const job of jobs.values()) {
    const needs = [];
    for (let i = 0; i < job.lines.length; i += 1) {
      const line = job.lines[i];
      const inlineSingle = /^\s+needs:\s*([a-zA-Z0-9_-]+)\s*$/.exec(line);
      if (inlineSingle) {
        needs.push(inlineSingle[1]);
        continue;
      }
      const inlineList = /^\s+needs:\s*\[([^\]]*)\]\s*$/.exec(line);
      if (inlineList) {
        for (const item of inlineList[1].split(',')) {
          const cleaned = item.trim().replace(/^['"]|['"]$/g, '');
          if (cleaned) needs.push(cleaned);
        }
        continue;
      }
      if (/^\s+needs:\s*$/.test(line)) {
        const baseIndent = line.search(/\S/);
        for (let j = i + 1; j < job.lines.length; j += 1) {
          const next = job.lines[j];
          if (!next.trim()) continue;
          if (next.search(/\S/) <= baseIndent) break;
          const listItem = /^\s+-\s+['"]?([a-zA-Z0-9_-]+)['"]?\s*$/.exec(next);
          if (listItem) needs.push(listItem[1]);
        }
      }
    }

    const steps = [];
    const stepsIdx = job.lines.findIndex((line) => /^\s+steps:\s*$/.test(line));
    if (stepsIdx >= 0) {
      const stepsHeaderIndent = job.lines[stepsIdx].search(/\S/);
      let stepIndent = -1;
      let currentStep = null;
      for (let i = stepsIdx + 1; i < job.lines.length; i += 1) {
        const line = job.lines[i];
        if (!line.trim()) continue;
        const indent = line.search(/\S/);
        if (indent <= stepsHeaderIndent) break;
        if (stepIndent < 0 && /^\s*-\s/.test(line)) stepIndent = indent;
        if (indent === stepIndent && /^\s*-\s/.test(line)) {
          currentStep = [line];
          steps.push(currentStep);
        } else if (currentStep) {
          currentStep.push(line);
        }
      }
    }

    job.needs = needs;
    job.steps = steps.map((stepLines) => {
      const text = stepLines.join('\n');
      const hasDockerPush = /\buses:\s*docker\/build-push-action\b/.test(text)
        && /^\s*push:\s*(?:true|'true'|"true")\s*$/im.test(text);
      const hasGate = !hasDockerPush && hasPrePushGate(text);
      return { text, hasDockerPush, hasGate };
    });
  }

  return jobs;
}

function hasNeededGateJob(jobs, jobName, visited = new Set()) {
  const job = jobs.get(jobName);
  if (!job) return false;
  for (const depName of job.needs) {
    if (visited.has(depName)) continue;
    visited.add(depName);
    const dep = jobs.get(depName);
    if (!dep) continue;
    if (dep.steps.some((step) => step.hasGate)) return true;
    if (hasNeededGateJob(jobs, depName, visited)) return true;
  }
  return false;
}

/**
 * Rule B — Container Publish Workflow Pre-Push Gate.
 * Auto-discovers `.github/workflows/publish-*.yml` files and enforces that any job
 * using `docker/build-push-action` with `push: true` runs a test step or `/health`
 * container smoke check before pushing images (earlier in the same job or via `needs:`).
 */
export function verifyPublishWorkflowGates(repoRoot, { pendingWorkflows = [] } = {}) {
  const pendingSet = new Set(pendingWorkflows);
  const workflowsDir = path.join(repoRoot, '.github', 'workflows');
  if (!fs.existsSync(workflowsDir)) return { checked: [], gated: [], pending: [] };

  const files = fs.readdirSync(workflowsDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && /^publish-.*\.ya?ml$/i.test(ent.name))
    .map((ent) => ent.name)
    .sort();

  const gated = [];
  const pending = [];
  const violations = [];

  for (const name of files) {
    const rel = `.github/workflows/${name}`;
    const raw = fs.readFileSync(path.join(workflowsDir, name), 'utf8');
    const clean = stripYamlComments(raw);
    const jobs = parseWorkflowJobs(clean);
    const pushJobs = [...jobs.values()].filter((job) => job.steps.some((step) => step.hasDockerPush));
    if (pushJobs.length === 0) continue;

    gated.push(name);
    let missingGate = false;
    for (const job of pushJobs) {
      const firstPushIdx = job.steps.findIndex((step) => step.hasDockerPush);
      const hasSameJobGate = job.steps.slice(0, firstPushIdx).some((step) => step.hasGate);
      const hasUpstreamGate = hasNeededGateJob(jobs, job.name);
      if (!hasSameJobGate && !hasUpstreamGate) {
        missingGate = true;
        break;
      }
    }

    if (missingGate) {
      if (pendingSet.has(name)) {
        pending.push(name);
      } else {
        violations.push(`${rel}: uses docker/build-push-action (push: true) without a pre-push test step or /health smoke check`);
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Publish workflow pre-push gate guardrail failed:\n  - ${violations.join('\n  - ')}\n`
      + 'Fix: add a pre-push test step (e.g. npm run test:<adapter> / node --test) or container /health smoke check before docker/build-push-action with push: true.',
    );
  }

  return { checked: files, gated, pending };
}

/**
 * Strips JS single-line (`//`) and block (`/* ... *\/`) comments while preserving
 * string and template literals and newline counts so line numbers stay accurate.
 */
function stripJsCommentsPreserveLines(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let state = 'code'; // 'code' | 'single' | 'double' | 'template' | 'lineComment' | 'blockComment'
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'lineComment';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'blockComment';
        i += 2;
        continue;
      }
      if (ch === "'") state = 'single';
      else if (ch === '"') state = 'double';
      else if (ch === '`') state = 'template';
      out += ch;
      i += 1;
    } else if (state === 'lineComment') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      }
      i += 1;
    } else if (state === 'blockComment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
    } else if (state === 'single' || state === 'double' || state === 'template') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if ((state === 'single' && ch === "'")
        || (state === 'double' && ch === '"')
        || (state === 'template' && ch === '`')) {
        state = 'code';
      }
      i += 1;
    }
  }
  return out;
}

/**
 * Rule C — Forbidden Legacy/Typo Hub Auth Header.
 * Scans `adapters/<name>/src/**` and fails if any file references the wrong `X-Host-Token`
 * header instead of the canonical `X-Hub-Host-Token` header.
 */
export function verifyForbiddenHostTokenHeader(repoRoot) {
  const adaptersRoot = path.join(repoRoot, 'adapters');
  if (!fs.existsSync(adaptersRoot)) return { checkedFiles: 0 };

  const violations = [];
  let checkedFiles = 0;

  for (const ent of fs.readdirSync(adaptersRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const srcDir = path.join(adaptersRoot, ent.name, 'src');
    if (!fs.existsSync(srcDir) || !fs.lstatSync(srcDir).isDirectory()) continue;
    const files = walkFiles(srcDir, (name) => SOURCE_FILE_RE.test(name)).sort();
    for (const absFile of files) {
      checkedFiles += 1;
      const rel = path.relative(repoRoot, absFile).replace(/\\/g, '/');
      const stripped = stripJsCommentsPreserveLines(fs.readFileSync(absFile, 'utf8'));
      const lines = stripped.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx += 1) {
        if (FORBIDDEN_HOST_TOKEN_RE.test(lines[idx])) {
          violations.push(`${rel}:${idx + 1}: forbidden legacy/typo header "X-Host-Token" (use canonical "X-Hub-Host-Token")`);
        }
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Forbidden Hub auth header guardrail failed:\n  - ${violations.join('\n  - ')}\n`
      + 'Fix: replace X-Host-Token with the canonical X-Hub-Host-Token header.',
    );
  }

  return { checkedFiles };
}

function parseStringLiteralArray(literalBody, location) {
  const text = literalBody.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '');
  const strings = /(['"])([^'"\r\n\\]+)\1/g;
  const files = [...text.matchAll(strings)].map((match) => match[2]);
  if (!files.length || text.replace(strings, '').replace(/[\s,]/g, '')) {
    throw new Error(`${location}: release file list must contain literal relative file paths`);
  }
  return files;
}

/**
 * Rule D — Release Bundle Include Parity.
 * Auto-discovers any adapter with a `scripts/build-release.mjs` declaring an explicit
 * static `INCLUDE_FILES` / `*_BUNDLE_FILES` / `*_RELEASE_FILES` array, and verifies that
 * every runtime `.mjs` module under `adapters/<name>/src/` is included and exists.
 */
export function verifyAdapterReleaseIncludes(repoRoot) {
  const adapters = discoverAdapterPackages(repoRoot);
  const checkedAdapters = [];
  const violations = [];

  for (const adapter of adapters) {
    const buildScriptAbs = path.join(adapter.absDir, 'scripts', 'build-release.mjs');
    if (!fs.existsSync(buildScriptAbs) || !fs.lstatSync(buildScriptAbs).isFile()) continue;
    const buildScriptRel = `${adapter.relDir}/scripts/build-release.mjs`;
    const source = fs.readFileSync(buildScriptAbs, 'utf8');
    const matches = [...source.matchAll(STATIC_RELEASE_LIST_RE)];
    if (matches.length === 0) continue;

    const declaredSet = new Set();
    for (const match of matches) {
      const varName = match[1];
      const entries = parseStringLiteralArray(match[2], `${buildScriptRel} (${varName})`);
      for (const entry of entries) {
        const normalized = entry.replace(/\\/g, '/').replace(/^\.\//, '');
        const adapterRelative = normalized.startsWith(`${adapter.relDir}/`)
          ? normalized.slice(adapter.relDir.length + 1)
          : normalized;
        declaredSet.add(adapterRelative);
        const absTarget = normalized.startsWith(`${adapter.relDir}/`)
          ? path.join(repoRoot, normalized)
          : path.join(adapter.absDir, adapterRelative);
        if (!fs.existsSync(absTarget) || !fs.lstatSync(absTarget).isFile()) {
          violations.push(`${buildScriptRel}: declared release file does not exist: ${entry}`);
        }
      }
    }

    const srcDir = path.join(adapter.absDir, 'src');
    if (fs.existsSync(srcDir) && fs.lstatSync(srcDir).isDirectory()) {
      const runtimeMjs = walkFiles(
        srcDir,
        (name) => name.endsWith('.mjs') && !/\.(?:test|spec)\.mjs$/i.test(name),
      )
        .map((absFile) => path.relative(adapter.absDir, absFile).replace(/\\/g, '/'))
        .sort();
      const missing = runtimeMjs.filter((relFile) => !declaredSet.has(relFile));
      if (missing.length > 0) {
        violations.push(`${buildScriptRel}: runtime .mjs module(s) missing from release bundle list: ${missing.join(', ')}`);
      }
    }

    checkedAdapters.push({
      adapter: adapter.name,
      script: buildScriptRel,
      fileCount: declaredSet.size,
    });
  }

  if (violations.length > 0) {
    throw new Error(
      `Adapter release bundle parity guardrail failed:\n  - ${violations.join('\n  - ')}\n`
      + 'Fix: add every runtime src/**/*.mjs module to the release file list in scripts/build-release.mjs (and remove stale entries).',
    );
  }

  return { checkedAdapters };
}
