#!/usr/bin/env node
/**
 * Export a clean, standalone open-source snapshot of Web Agent Hub without
 * private/DSH-only files, self-hosted runner workflows, or personal domains.
 *
 * Usage:
 *   node scripts/export-opensource-repo.mjs --out <dir> [--verify] [--force]
 *   node scripts/export-opensource-repo.mjs --dry-run [--out <dir>]
 *
 * Set HUB_EXPORT_EXTRA_FORBIDDEN_TERMS to a JSON array of case-insensitive
 * literal deployment identifiers in the local process, not in source control.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactSourcePath, scanSourceText } from './source-sanitization.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SOURCE_ROOT = path.resolve(__dirname, '..');

const EXCLUDED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.azure',
  '.hub-uploads',
  '.impeccable',
  'dist',
]);

const EXCLUDED_REL_PREFIXES = [
  'adapters/dsh-plugin',
  'docs/research',
  'web/releases',
  'owner',
];

const EXCLUDED_REL_FILES = new Set([
  '.github/workflows/release-dsh-plugin.yml',
  'scripts/export-opensource-repo.mjs',
  'scripts/verify-fast.mjs',
  'scripts/test/verify-fast.test.mjs',
  'api/test/export-opensource.test.js',
  '.env',
  '.env.local',
  '.env.copilot-worker',
  'local.settings.json',
]);

const EXCLUDED_FILE_PATTERNS = [
  /^\.env\..+\.local$/i,
  /\.tgz$/i,
  /^\.DS_Store$/,
  /^Thumbs\.db$/i,
];

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.md', '.txt',
  '.html', '.css', '.svg', '.bicep', '.ps1', '.sh', '.webmanifest',
  '.gitignore', '.example',
]);

export function normalizeRelPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

export function shouldExcludeRelPath(relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return false;
  const parts = norm.split('/');
  for (const part of parts) {
    if (EXCLUDED_DIR_NAMES.has(part)) return true;
  }
  for (const prefix of EXCLUDED_REL_PREFIXES) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) return true;
  }
  if (EXCLUDED_REL_FILES.has(norm)) return true;
  const base = parts[parts.length - 1];
  for (const rx of EXCLUDED_FILE_PATTERNS) {
    if (rx.test(base)) return true;
  }
  return false;
}

export function buildOpensourceCiWorkflow() {
  return `name: CI

on:
  push:
    branches: [main]
  pull_request:

concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - name: Install API dependencies
        run: npm --prefix api ci --no-audit --no-fund || npm --prefix api install --no-audit --no-fund
      - name: Run API tests
        run: npm run test:api
      - name: Test Copilot worker
        run: npm run test:copilot
      - name: Verify Web mobile-first UX invariants
        run: npm run test:web
`;
}

export function buildOpensourceDeploySwaWorkflow() {
  return `name: Deploy Azure Static Web App

on:
  push:
    branches: [main]
    paths:
      - 'web/**'
      - 'api/**'
      - 'adapters/shared/**'
      - 'adapters/copilot-worker/**'
      - 'scripts/configure-swa-deployment.mjs'
      - '.github/workflows/deploy-swa.yml'
  workflow_dispatch:

concurrency:
  group: deploy-swa-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '20'
      - name: Build public Copilot worker release bundle
        run: node adapters/copilot-worker/scripts/build-release.mjs --out web/releases/copilot-worker
      - name: Install production API dependencies
        run: npm --prefix api ci --omit=dev --no-audit --no-fund || npm --prefix api install --omit=dev --no-audit --no-fund
      - name: Stamp Web asset URLs
        run: node scripts/configure-swa-deployment.mjs --html-only
      - name: Deploy to Azure Static Web Apps
        env:
          CI: 'true'
          SWA_CLI_DEPLOYMENT_TOKEN: \${{ secrets.AZURE_STATIC_WEB_APPS_API_TOKEN }}
        run: npx --yes @azure/static-web-apps-cli deploy ./web --api-location ./api --api-language node --api-version 20 --env production --no-use-keychain
`;
}

export function buildOpensourceVerifyCiLocal() {
  return `#!/usr/bin/env node
/**
 * Local 3-stage CI runner matching \`.github/workflows/ci.yml\`:
 *   1. API unit tests (\`api/test/*.test.js\`) — uses a temporary \`@azure/functions\`
 *      registration stub automatically when \`api/node_modules/@azure/functions\` is
 *      absent (e.g. offline or npm-restricted hosts).
 *   2. Copilot worker unit tests (\`adapters/copilot-worker/test/*.test.mjs\`)
 *   3. Web mobile-first UX / CSP / cache-busting verification
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const major = Number(String(process.versions.node || '0').split('.')[0]);
if (!Number.isFinite(major) || major < 22) {
  console.error(\`[verify-ci-local] Requires Node.js >= 22 (current: v\${process.versions.node}).\`);
  process.exit(1);
}

function listTests(dirRel, suffix) {
  const dir = path.join(root, dirRel);
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(suffix))
    .sort()
    .map((f) => path.join(dir, f));
}

function resolveEnvWithGit(baseEnv = process.env) {
  if (process.platform !== 'win32') return baseEnv;
  const pathKey = Object.keys(baseEnv).find((k) => k.toLowerCase() === 'path') || 'Path';
  const currentPath = String(baseEnv[pathKey] || '');
  const hasGitOnPath = currentPath
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) => fs.existsSync(path.join(dir, 'git.exe')));
  if (hasGitOnPath) return baseEnv;

  const localAppData = baseEnv.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [];
  if (fs.existsSync(localAppData)) {
    for (const entry of fs.readdirSync(localAppData)) {
      if (!entry.startsWith('github-copilot-git-')) continue;
      const cmdDir = path.join(localAppData, entry, 'cmd');
      if (fs.existsSync(path.join(cmdDir, 'git.exe'))) {
        const mtime = fs.statSync(path.join(cmdDir, 'git.exe')).mtimeMs;
        candidates.push({ dir: cmdDir, mtime });
      }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const fallbackDirs = [
    ...candidates.map((c) => c.dir),
    'C:\\\\Program Files\\\\Git\\\\cmd',
    'C:\\\\Program Files (x86)\\\\Git\\\\cmd',
  ];
  const gitDir = fallbackDirs.find((dir) => fs.existsSync(path.join(dir, 'git.exe')));
  if (!gitDir) return baseEnv;
  console.log(\`[verify-ci-local] git not in PATH; prepending \${gitDir}\`);
  return { ...baseEnv, [pathKey]: \`\${gitDir}\${path.delimiter}\${currentPath}\` };
}

const ciEnv = resolveEnvWithGit(process.env);

function runNode(args, env = ciEnv) {
  execFileSync(process.execPath, args, {
    cwd: root,
    env,
    stdio: 'inherit',
  });
}

let stubRoot = '';
try {
  console.log('\\n=== [1/3] API unit tests ===');
  const hasAzureFn = fs.existsSync(path.join(root, 'api', 'node_modules', '@azure', 'functions'));
  const apiEnv = { ...ciEnv };
  if (!hasAzureFn) {
    stubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-azure-stub-'));
    const azFnDir = path.join(stubRoot, '@azure', 'functions');
    fs.mkdirSync(azFnDir, { recursive: true });
    fs.writeFileSync(path.join(azFnDir, 'index.js'), 'module.exports = { app: { http() {} } };\\n', 'utf8');
    apiEnv.NODE_PATH = apiEnv.NODE_PATH ? \`\${stubRoot}\${path.delimiter}\${apiEnv.NODE_PATH}\` : stubRoot;
    console.log('[verify-ci-local] api/node_modules/@azure/functions not found; using temporary offline stub.');
  }
  runNode(['--test', ...listTests('api/test', '.test.js')], apiEnv);

  console.log('\\n=== [2/3] Copilot worker unit tests ===');
  runNode(['--test', ...listTests('adapters/copilot-worker/test', '.test.mjs')]);

  console.log('\\n=== [3/3] Verify Web mobile-first UX invariants ===');
  runNode([path.join(root, 'scripts', 'verify-web-mobile.mjs')]);

  console.log('\\n[verify-ci-local] ALL 3 CI STAGES PASSED.');
} finally {
  if (stubRoot) {
    fs.rmSync(stubRoot, { recursive: true, force: true });
  }
}
`;
}

export function transformRootPackageJson(rawText) {
  const pkg = JSON.parse(rawText);
  pkg.description = 'Mobile-first Web Agent Hub for remotely controlling local Copilot agents over Azure SWA + Web PubSub + Storage';
  const scripts = { ...(pkg.scripts || {}) };
  delete scripts['test:dsh'];
  delete scripts['build:dsh'];
  delete scripts['verify:fast'];
  scripts.test = 'npm run test:api && npm run test:copilot && npm run test:web';
  pkg.scripts = scripts;
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

export function transformExportedFile(relPath, content) {
  const norm = normalizeRelPath(relPath);
  if (norm === '.github/workflows/ci.yml') {
    return buildOpensourceCiWorkflow();
  }
  if (norm === '.github/workflows/deploy-swa.yml') {
    return buildOpensourceDeploySwaWorkflow();
  }
  if (norm === 'package.json') {
    return transformRootPackageJson(content);
  }
  if (norm === 'scripts/verify-ci-local.mjs') {
    return buildOpensourceVerifyCiLocal();
  }
  if (norm === 'README.md') {
    content = content.replace(/^Fast verification requires[\s\S]*?(?=^Host heartbeats)/m,
      'Requires Node.js `>= 22`. Run `npm run test:ci` for the API, Copilot worker, and Web checks.\n\n');
  }
  if (norm === 'AGENTS.md') {
    content = content
      .replace(/^## Local Fast Feedback & PR Merge Gates[\s\S]*?(?=^## )/m,
        '## Local Verification & PR CI\n\nRun `npm run test:ci` (Node.js >= 22) for API, Copilot worker, and Web checks. Require green PR CI before merging.\n\n')
      .replace(/(^## Final commit and cleanup\r?\n\r?\n)[\s\S]*?(?=^- After merging\/pushing)/m,
        '$1- Before pushing or merging, rebase onto the latest `origin/main` and rerun `npm run test:ci`.\n');
  }
  return content;
}

function isLikelyTextFile(relPath) {
  const base = path.basename(relPath);
  if (base === 'LICENSE' || base === '.gitignore' || base === '.env.example') return true;
  const ext = path.extname(relPath).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

const NO_DSH_REF_PREFIXES = [
  'adapters/copilot-worker/',
  'adapters/shared/',
  '.github/workflows/',
];

const NO_DSH_REF_FILES = new Set([
  'package.json',
  'scripts/verify-ci-local.mjs',
]);

export function scanTextForFindings(relPath, content, env = process.env) {
  const norm = normalizeRelPath(relPath);
  const file = redactSourcePath(norm, env);
  const findings = scanSourceText(norm, String(content || ''), env);
  const mustBeDshFree =
    NO_DSH_REF_FILES.has(norm) ||
    NO_DSH_REF_PREFIXES.some((prefix) => norm.startsWith(prefix));
  const lines = String(content || '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    if (mustBeDshFree && /\bdsh-plugin\b/i.test(lines[i])) {
      findings.push({
        file,
        line: i + 1,
        ruleId: 'dsh-plugin-reference',
      });
    }
  }
  return findings;
}

function walkFiles(rootDir, currentDir = rootDir, out = []) {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const abs = path.join(currentDir, entry.name);
    const rel = normalizeRelPath(path.relative(rootDir, abs));
    if (entry.isDirectory()) {
      walkFiles(rootDir, abs, out);
    } else if (entry.isFile()) {
      out.push({ abs, rel });
    }
  }
  return out;
}

export function scanExportedDirectory(targetDir) {
  const findings = [];
  const dshDir = path.join(targetDir, 'adapters', 'dsh-plugin');
  if (fs.existsSync(dshDir)) {
    findings.push({
      file: 'adapters/dsh-plugin',
      line: 0,
      ruleId: 'excluded-directory-present',
      description: 'adapters/dsh-plugin must not exist in open-source export',
      match: 'adapters/dsh-plugin',
    });
  }

  for (const { abs, rel } of walkFiles(targetDir)) {
    if (shouldExcludeRelPath(rel)) {
      findings.push({
        file: redactSourcePath(rel),
        line: 0,
        ruleId: 'excluded-path-present',
      });
      continue;
    }
    if (!isLikelyTextFile(rel)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    findings.push(...scanTextForFindings(rel, text));
  }
  return findings;
}

function outputFs(operation, run) {
  try {
    return run();
  } catch (error) {
    const code = typeof error?.code === 'string' && /^E[A-Z0-9_]+$/.test(error.code) ? ` (${error.code})` : '';
    throw new Error(`Could not ${operation}${code}.`);
  }
}

export function exportOpensourceRepo({
  sourceRoot = DEFAULT_SOURCE_ROOT,
  outDir = '',
  dryRun = false,
  verify = false,
  force = false,
} = {}) {
  const resolvedSource = path.resolve(sourceRoot);
  const resolvedOut = outDir ? path.resolve(outDir) : '';

  if (!dryRun && !resolvedOut) {
    throw new Error('Missing required --out <dir> argument (or pass --dry-run).');
  }

  if (resolvedOut) {
    if (path.parse(resolvedOut).root === resolvedOut) {
      throw new Error('Refusing to export to filesystem root.');
    }
    const relative = path.relative(resolvedSource, resolvedOut);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
      throw new Error('Refusing to export inside source repository.');
    }
  }

  const included = [];
  const excluded = [];
  const transformed = [];

  function collect(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = normalizeRelPath(path.relative(resolvedSource, abs));
      if (shouldExcludeRelPath(rel)) {
        excluded.push(rel);
        continue;
      }
      if (entry.isDirectory()) {
        collect(abs);
      } else if (entry.isFile()) {
        included.push({ abs, rel });
      }
    }
  }

  collect(resolvedSource);

  const findings = [];
  const textFiles = new Map();
  for (const { abs, rel } of included) {
    if (isLikelyTextFile(rel)) {
      const orig = fs.readFileSync(abs, 'utf8');
      const next = transformExportedFile(rel, orig);
      if (next !== orig) transformed.push(rel);
      textFiles.set(rel, next);
      findings.push(...scanTextForFindings(rel, next));
    } else {
      const bytes = fs.readFileSync(abs);
      findings.push(...scanTextForFindings(rel, bytes.includes(0) ? '' : bytes.toString('utf8')));
    }
  }
  if (dryRun) {
    return {
      dryRun: true,
      outDir: resolvedOut,
      includedCount: included.length,
      excludedCount: excluded.length,
      transformed,
      findings,
      verified: false,
    };
  }

  if (findings.length > 0) {
    const preview = findings.slice(0, 10).map(formatFinding).join('\n');
    throw new Error(`Open-source export pre-release scan failed with ${findings.length} finding(s):\n${preview}`);
  }

  if (fs.existsSync(resolvedOut)) {
    const existing = outputFs('inspect the output directory', () => fs.readdirSync(resolvedOut));
    if (existing.length > 0 && !force) {
      throw new Error('Output directory is not empty (pass --force to overwrite).');
    }
    if (existing.length > 0 && force) {
      outputFs('replace the output directory', () => fs.rmSync(resolvedOut, { recursive: true, force: true }));
    }
  }
  outputFs('create the output directory', () => fs.mkdirSync(resolvedOut, { recursive: true }));

  for (const { abs, rel } of included) {
    const dest = path.join(resolvedOut, rel);
    outputFs('write an exported file', () => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (textFiles.has(rel)) fs.writeFileSync(dest, textFiles.get(rel), 'utf8');
      else fs.copyFileSync(abs, dest);
    });
  }

  let verified = false;
  if (verify) {
    execFileSync(process.execPath, [path.join(resolvedOut, 'scripts', 'verify-ci-local.mjs')], {
      cwd: resolvedOut,
      stdio: 'inherit',
    });
    verified = true;
  }

  return {
    dryRun: false,
    outDir: resolvedOut,
    includedCount: included.length,
    excludedCount: excluded.length,
    transformed,
    findings,
    verified,
  };
}

function formatFinding(finding) {
  return `  - [${finding.ruleId}] ${finding.file}:${finding.line}`;
}

function parseCliArgs(argv) {
  const opts = {
    sourceRoot: DEFAULT_SOURCE_ROOT,
    outDir: '',
    dryRun: false,
    verify: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      opts.outDir = argv[++i];
    } else if (arg === '--source' && argv[i + 1]) {
      opts.sourceRoot = argv[++i];
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--verify') {
      opts.verify = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/export-opensource-repo.mjs --out <dir> [--dry-run] [--verify] [--force]');
      process.exit(0);
    }
  }
  return opts;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = exportOpensourceRepo(opts);
  const modeLabel = result.dryRun ? 'DRY-RUN' : 'EXPORTED';
  console.log(
    `[export-opensource] ${modeLabel}: ${result.includedCount} files included, ${result.excludedCount} paths excluded, ${result.transformed.length} files transformed, ${result.findings.length} scan findings.`,
  );
  if (result.findings.length > 0) {
    for (const f of result.findings) {
      console.error(formatFinding(f));
    }
    process.exit(1);
  }
  if (result.verified) {
    console.log(`[export-opensource] VERIFIED: exported repository passed scripts/verify-ci-local.mjs in ${result.outDir}`);
  }
}
