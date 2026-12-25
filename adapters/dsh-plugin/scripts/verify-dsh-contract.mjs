import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const baseline = JSON.parse(fs.readFileSync(path.join(root, 'dsh-baseline.json'), 'utf8'));
const patchText = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');

assert.equal(baseline.upstreamRepo, 'deepseek-ai/deepseek-harness');
assert.ok(typeof baseline.releaseTag === 'string' && baseline.releaseTag.length > 0, 'baseline.releaseTag required');
assert.ok(typeof baseline.version === 'string' && baseline.version.length > 0, 'baseline.version required');

assert.equal(pkg.dsh?.bundle?.patch, baseline.contract.bundle.patch);
for (const [expKey, expVal] of Object.entries(baseline.contract.bundle.exports)) {
  assert.equal(pkg.exports?.[expKey], expVal, `package.json exports["${expKey}"] mismatch`);
}
assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'dsh-web-agent-hub must stay zero-runtime-dependency');
assert.match(patchText, /name:\s*dsh-web-agent-hub/, 'cordis.patch.yml must register dsh-web-agent-hub');

const builtEntry = path.join(root, 'lib', 'index.js');
assert.ok(fs.existsSync(builtEntry), 'lib/index.js missing; run build first');

const mod = await import(pathToFileURL(builtEntry).href);
assert.equal(mod.name, 'web-agent-hub');
assert.ok(
  Array.isArray(mod.inject),
  'Cordis v4 inject must be an array of service names (object { required, optional } would treat "required"/"optional" as service names)',
);
assert.deepEqual(mod.inject, baseline.contract.inject);
assert.equal(typeof mod.apply, 'function');
assert.equal(typeof mod.startRuntime, 'function');
assert.equal(typeof mod.DshHotUpdater, 'function');
assert.equal(typeof mod.createCordisRunner, 'function');
assert.equal(typeof mod.toDshSessionId, 'function');
assert.equal(typeof mod.createUserPromptMessage, 'function');

const msg = mod.createUserPromptMessage('hello');
assert.equal(msg.role, 'user');
assert.deepEqual(msg.source, { kind: 'user' });
assert.deepEqual(msg.content, [{ type: 'text', text: 'hello' }]);
assert.ok(typeof msg.id === 'string' && msg.id.length > 0);
assert.match(
  String(baseline.contract?.events?.['session/event'] || ''),
  /\btoolCallId\b/,
  'dsh-baseline.json session/event contract must document ToolResultMessage.toolCallId',
);
assert.match(
  String(baseline.contract?.workspace?.mainDirectory || ''),
  /\bdefaultEnvironmentId\b/,
  'dsh-baseline.json workspace contract must document defaultEnvironmentId',
);
assert.match(
  String(baseline.contract?.workspace?.mainDirectory || ''),
  /\bmainDirectory\b/,
  'dsh-baseline.json workspace contract must document environments.mainDirectory',
);

const contractTree = await mod.collectWorkspaceTree(
  {
    workspaceRegistry: {
      archivedSessionIds: new Set(),
      environments: {
        mainDirectory(id) {
          return id === 'env-contract' ? '/tmp/dsh-contract-ws' : '';
        },
      },
      list() {
        return [{ id: 'ws-contract', defaultEnvironmentId: 'env-contract', title: 'Contract WS', sessionIds: [] }];
      },
    },
    sessionPersistence: { async list() { return []; } },
  },
  { inspectGit: null },
);
assert.equal(contractTree.length, 1);
assert.equal(contractTree[0].path, '/tmp/dsh-contract-ws');

console.log(`[dsh-web-agent-hub] verified DSH contract against baseline ${baseline.releaseTag}.`);
