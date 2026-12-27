import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  discoverAdapterPackages,
  verifyAdapterReleaseIncludes,
  verifyAdapterTestCoverage,
  verifyForbiddenHostTokenHeader,
  verifyPublishWorkflowGates,
} from '../verify-repo-guardrails.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-adapter-guardrails-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, relPath, content) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function seedWiredAdapterRepo(root) {
  write(root, 'adapters/shared/package.json', '{"name":"shared"}');
  write(root, 'adapters/notes-only/README.md', '# not a package');
  write(root, 'adapters/alpha-bot/package.json', '{"name":"alpha-bot","version":"1.0.0"}');
  write(root, 'adapters/alpha-bot/test/alpha.test.mjs', 'export {};\n');
  write(root, 'package.json', JSON.stringify({
    scripts: {
      'test:alpha': 'node --test adapters/alpha-bot/test/*.test.mjs',
      test: 'npm run test:alpha',
    },
  }, null, 2));
  write(root, 'scripts/verify-fast.mjs', "if (name.startsWith('adapters/')) selected.add('adapters');\n");
  write(root, 'scripts/verify-ci-local.mjs', "listTests('adapters/alpha-bot/test', '.test.mjs');\n");
  write(root, '.github/workflows/ci.yml', 'run: node scripts/verify-ci-local.mjs --fast-stages=adapters,guardrails\n');
}

test('Rule A: auto-discovers adapter packages (excluding shared) and enforces test/, package.json, verify-fast, and ci.yml coverage', (t) => {
  const root = makeFixture(t);
  seedWiredAdapterRepo(root);

  assert.deepEqual(discoverAdapterPackages(root).map((a) => a.name), ['alpha-bot']);
  assert.deepEqual(verifyAdapterTestCoverage(root), { adapters: ['alpha-bot'], pending: [] });

  // Add a brand-new adapter without tests or CI wiring -> Red.
  write(root, 'adapters/beta-cam/package.json', '{"name":"beta-cam","version":"0.1.0"}');
  assert.throws(
    () => verifyAdapterTestCoverage(root),
    /adapters\/beta-cam: missing test\/ directory[\s\S]*root package\.json "test" script[\s\S]*verify-fast\.mjs[\s\S]*ci\.yml/,
  );

  // Add empty test/ dir -> still Red for missing test file.
  fs.mkdirSync(path.join(root, 'adapters', 'beta-cam', 'test'), { recursive: true });
  assert.throws(() => verifyAdapterTestCoverage(root), /adapters\/beta-cam: missing test\/ directory with at least one test file/);

  // Add test file + standalone script NOT called by root "test" -> still Red.
  write(root, 'adapters/beta-cam/test/beta.test.mjs', 'export {};\n');
  write(root, 'package.json', JSON.stringify({
    scripts: {
      'test:alpha': 'node --test adapters/alpha-bot/test/*.test.mjs',
      'test:beta': 'node --test adapters/beta-cam/test/*.test.mjs',
      test: 'npm run test:alpha',
    },
  }, null, 2));
  assert.throws(() => verifyAdapterTestCoverage(root), /adapters\/beta-cam: missing coverage in root package\.json "test" script/);

  // Non-test scripts (build:beta), prefix collisions (alpha vs alpha-bot), and commented references must fail Red.
  write(root, 'adapters/alpha/package.json', '{"name":"alpha","version":"1.0.0"}');
  write(root, 'adapters/alpha/test/alpha.test.mjs', 'export {};\n');
  write(root, 'package.json', JSON.stringify({
    scripts: {
      'test:alpha': 'node --test adapters/alpha-bot/test/*.test.mjs',
      'build:beta': 'node adapters/beta-cam/scripts/build.mjs',
      'test:beta': 'node --test adapters/beta-cam/test/*.test.mjs',
      test: 'npm run test:alpha && npm run build:beta',
    },
  }, null, 2));
  write(root, 'scripts/verify-fast.mjs', "if (name.startsWith('adapters/')) selected.add('adapters');\n// npm run test:beta\n");
  write(root, '.github/workflows/ci.yml', 'run: node scripts/verify-ci-local.mjs --fast-stages=adapters,guardrails\n# run: npm run test:beta\n');
  assert.throws(() => verifyAdapterTestCoverage(root), /adapters\/alpha: missing coverage in root package\.json[\s\S]*adapters\/beta-cam: missing coverage in root package\.json/);

  // Remove prefix fixture and wire beta-cam cleanly into root "test", verify-fast.mjs, and ci.yml -> Green.
  fs.rmSync(path.join(root, 'adapters', 'alpha'), { recursive: true, force: true });
  write(root, 'package.json', JSON.stringify({
    scripts: {
      'test:alpha': 'node --test adapters/alpha-bot/test/*.test.mjs',
      'test:beta': 'node --test adapters/beta-cam/test/*.test.mjs',
      test: 'npm run test:alpha && npm run test:beta',
    },
  }, null, 2));
  write(root, 'scripts/verify-fast.mjs', "if (name.startsWith('adapters/')) selected.add('adapters');\nconst extra = ['test:beta'];\n");
  write(root, '.github/workflows/ci.yml', 'run: node scripts/verify-ci-local.mjs --fast-stages=adapters,guardrails\nrun: npm run test:beta\n');
  assert.deepEqual(verifyAdapterTestCoverage(root), { adapters: ['alpha-bot', 'beta-cam'], pending: [] });
});

test('Rule B: auto-discovers publish-*.yml workflows and requires a pre-push test or /health smoke gate before docker build-push', (t) => {
  const root = makeFixture(t);

  // Non-push or non-docker publish workflow is allowed.
  write(root, '.github/workflows/publish-docs.yml', `
jobs:
  publish:
    steps:
      - uses: docker/build-push-action@v6
        with:
          push: false
`);
  assert.deepEqual(verifyPublishWorkflowGates(root), { checked: ['publish-docs.yml'], gated: [], pending: [] });

  // Push workflow with no pre-push gate -> Red.
  const barePush = `
jobs:
  publish:
    steps:
      - uses: actions/checkout@v4
      - name: Build and push
        uses: docker/build-push-action@v6
        with:
          push: true
          tags: ghcr.io/org/svc:latest
`;
  write(root, '.github/workflows/publish-svc.yml', barePush);
  assert.throws(() => verifyPublishWorkflowGates(root), /publish-svc\.yml: uses docker\/build-push-action \(push: true\) without a pre-push/);

  // Commented-out test step or test step placed AFTER push -> still Red.
  write(root, '.github/workflows/publish-svc.yml', `
jobs:
  publish:
    steps:
      - uses: actions/checkout@v4
      # - run: npm run test:svc
      - name: Build and push
        uses: docker/build-push-action@v6
        with:
          push: true
      - name: Too late
        run: npm run test:svc
`);
  assert.throws(() => verifyPublishWorkflowGates(root), /publish-svc\.yml/);

  // Pre-push test step before docker/build-push-action -> Green.
  write(root, '.github/workflows/publish-svc.yml', `
jobs:
  publish:
    steps:
      - uses: actions/checkout@v4
      - name: Run unit tests
        run: npm run test:svc
      - name: Build and push
        uses: docker/build-push-action@v6
        with:
          push: true
`);
  assert.deepEqual(verifyPublishWorkflowGates(root), {
    checked: ['publish-docs.yml', 'publish-svc.yml'],
    gated: ['publish-svc.yml'],
    pending: [],
  });

  // Unordered YAML step (with: push: true before uses: docker/build-push-action) without gate -> Red.
  write(root, '.github/workflows/publish-svc.yml', `
jobs:
  publish:
    steps:
      - uses: actions/checkout@v4
      - name: Push first
        with:
          push: true
        uses: docker/build-push-action@v6
`);
  assert.throws(() => verifyPublishWorkflowGates(root), /publish-svc\.yml/);

  // Separate parallel test job without needs: on publish job -> Red.
  write(root, '.github/workflows/publish-svc.yml', `
jobs:
  test:
    steps:
      - run: npm run test:svc
  publish:
    steps:
      - uses: docker/build-push-action@v6
        with:
          push: true
`);
  assert.throws(() => verifyPublishWorkflowGates(root), /publish-svc\.yml/);

  // Separate test job wired via needs: on publish job -> Green.
  write(root, '.github/workflows/publish-svc.yml', `
jobs:
  test:
    steps:
      - run: npm run test:svc
  publish:
    needs: test
    steps:
      - uses: docker/build-push-action@v6
        with:
          push: true
`);
  assert.deepEqual(verifyPublishWorkflowGates(root).gated, ['publish-svc.yml']);

  // Pre-push container /health smoke check -> Green.
  write(root, '.github/workflows/publish-svc.yml', `
jobs:
  publish:
    steps:
      - uses: actions/checkout@v4
      - name: Smoke test container health
        run: |
          docker run -d --name smoke -p 8080:8080 svc:test
          curl -fsS http://127.0.0.1:8080/health
      - name: Build and push
        uses: docker/build-push-action@v6
        with:
          push: true
`);
  assert.deepEqual(verifyPublishWorkflowGates(root).gated, ['publish-svc.yml']);
});

test('Rule C: rejects legacy/typo X-Host-Token in adapters/*/src/** while allowing canonical X-Hub-Host-Token and comments', (t) => {
  const root = makeFixture(t);
  write(root, 'adapters/bot/src/client.mjs', `
// Never send X-Host-Token; Hub requires X-Hub-Host-Token.
export function headers(tok) {
  return { 'X-Hub-Host-Token': tok };
}
`);
  write(root, 'adapters/bot/test/client.test.mjs', "const forbidden = 'X-Host-Token';\n");
  assert.deepEqual(verifyForbiddenHostTokenHeader(root), { checkedFiles: 1 });

  // Introduce typo header -> Red.
  write(root, 'adapters/bot/src/bad.mjs', "export const h = (t) => ({ 'X-Host-Token': t });\n");
  assert.throws(
    () => verifyForbiddenHostTokenHeader(root),
    /adapters\/bot\/src\/bad\.mjs:1: forbidden legacy\/typo header "X-Host-Token"/,
  );

  // Fix to canonical header -> Green.
  write(root, 'adapters/bot/src/bad.mjs', "export const h = (t) => ({ 'X-Hub-Host-Token': t });\n");
  assert.deepEqual(verifyForbiddenHostTokenHeader(root), { checkedFiles: 2 });

  // Real repository must have zero violations.
  assert.ok(verifyForbiddenHostTokenHeader(ROOT).checkedFiles > 0);
});

test('Rule D: enforces release bundle include parity for any adapter build-release.mjs declaring a static file list', (t) => {
  const root = makeFixture(t);
  write(root, 'adapters/gw/package.json', '{"name":"gw","version":"1.0.0"}');
  write(root, 'adapters/gw/src/index.mjs', 'export const a = 1;\n');
  write(root, 'adapters/gw/src/helper.mjs', 'export const b = 2;\n');
  write(root, 'adapters/gw/scripts/build-release.mjs', `
export const GW_BUNDLE_FILES = Object.freeze([
  'package.json',
  'src/index.mjs',
]);
`);

  // Missing src/helper.mjs -> Red.
  assert.throws(
    () => verifyAdapterReleaseIncludes(root),
    /adapters\/gw\/scripts\/build-release\.mjs: runtime \.mjs module\(s\) missing from release bundle list: src\/helper\.mjs/,
  );

  // Add src/helper.mjs + a stale nonexistent file -> Red.
  write(root, 'adapters/gw/scripts/build-release.mjs', `
export const GW_BUNDLE_FILES = Object.freeze([
  'package.json',
  'src/index.mjs',
  'src/helper.mjs',
  'src/ghost.mjs',
]);
`);
  assert.throws(
    () => verifyAdapterReleaseIncludes(root),
    /declared release file does not exist: src\/ghost\.mjs/,
  );

  // Semicolon-less array missing src/helper.mjs -> Red.
  write(root, 'adapters/gw/scripts/build-release.mjs', `
export const GW_BUNDLE_FILES = Object.freeze([
  'package.json',
  'src/index.mjs',
])
`);
  assert.throws(
    () => verifyAdapterReleaseIncludes(root),
    /adapters\/gw\/scripts\/build-release\.mjs: runtime \.mjs module\(s\) missing from release bundle list: src\/helper\.mjs/,
  );

  // Exact parity without trailing semicolon -> Green.
  write(root, 'adapters/gw/scripts/build-release.mjs', `
export const GW_BUNDLE_FILES = Object.freeze([
  'package.json',
  'src/index.mjs',
  'src/helper.mjs',
])
`);
  assert.deepEqual(verifyAdapterReleaseIncludes(root), {
    checkedAdapters: [{ adapter: 'gw', script: 'adapters/gw/scripts/build-release.mjs', fileCount: 3 }],
  });

  // Real repository checks stackchan-gateway release builder cleanly.
  const real = verifyAdapterReleaseIncludes(ROOT);
  assert.ok(real.checkedAdapters.some((entry) => entry.adapter === 'stackchan-gateway'));
});
