import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSkillBudgetSummaryCollector,
  resolveSkillDirectories,
  scanSkillBudget,
  summarizeSkillBudget,
} from '../../shared/skillBudget.mjs';
import { createDshControlPlaneInfo, isDshRuntimeAvailable } from '../src/controlPlane.mjs';
import { startRuntime } from '../src/runtime.mjs';

function makeSkillFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-skill-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const alphaDir = path.join(root, 'alpha');
  const betaDir = path.join(root, 'beta');
  fs.mkdirSync(alphaDir, { recursive: true });
  fs.mkdirSync(betaDir, { recursive: true });
  fs.writeFileSync(path.join(alphaDir, 'SKILL.md'), '---\nname: alpha\ndescription: Alpha skill summary\n---\nBody\n');
  fs.writeFileSync(path.join(betaDir, 'SKILL.md'), '---\nname: beta\ndescription: Beta skill summary\n---\nBody\n');
  return root;
}

test('shared skillBudget collector caches secret-safe summary within TTL and refreshes after expiry', (t) => {
  const skillRoot = makeSkillFixture(t);
  let clock = 1000;
  let scanCalls = 0;
  const collect = createSkillBudgetSummaryCollector({
    skillDirectories: [skillRoot],
    budgetChars: 30,
    ttlMs: 60_000,
    now: () => clock,
    scan: (opts) => {
      scanCalls += 1;
      return scanSkillBudget(opts);
    },
  });

  const first = collect();
  assert.deepEqual(first, {
    totalSkills: 2,
    totalChars: 'Alpha skill summary'.length + 'Beta skill summary'.length,
    budgetChars: 30,
    exceeded: true,
  });
  assert.deepEqual(Object.keys(first).sort(), ['budgetChars', 'exceeded', 'totalChars', 'totalSkills']);
  assert.equal(scanCalls, 1);

  clock += 30_000;
  assert.deepEqual(collect(), first);
  assert.equal(scanCalls, 1, 'within 60s TTL should reuse cached summary');

  clock += 31_000;
  assert.deepEqual(collect(), first);
  assert.equal(scanCalls, 2, 'after 60s TTL should re-scan');
});

test('shared skillBudget collector never throws on scan errors and omits invalid frontmatter summaries', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-skill-err-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const broken = path.join(root, 'broken');
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, 'SKILL.md'), '---\nname: missing-desc\n---\n');

  const collectBroken = createSkillBudgetSummaryCollector({ skillDirectories: [root] });
  assert.equal(collectBroken(), null);

  const collectThrowing = createSkillBudgetSummaryCollector({
    skillDirectories: [root],
    scan: () => { throw new Error('disk failure'); },
  });
  assert.equal(collectThrowing(), null);
  assert.equal(summarizeSkillBudget({ errors: [], totalSkills: -1, descriptionChars: 0, budgetChars: 100, exceeded: false }), null);
  assert.deepEqual(resolveSkillDirectories({ homeDir: root, skillDirectories: [path.join(root, 'does-not-exist')] }), []);
});

test('createDshControlPlaneInfo reports Cordis runtime availability, update mode, and cached skillBudget', (t) => {
  const skillRoot = makeSkillFixture(t);
  const healthyCtx = { get: (k) => (k === 'agents' ? { create: async () => ({}) } : undefined) };
  assert.equal(isDshRuntimeAvailable(healthyCtx), true);

  const info = createDshControlPlaneInfo(healthyCtx, {
    getUpdateStatus: () => ({ managed: true, mode: 'http' }),
    skillDirectories: [skillRoot],
  })();
  assert.equal(info.runtimeMode, 'http-release');
  assert.equal(info.autoUpdateEnabled, true);
  assert.equal(info.sdkAvailable, true);
  assert.equal(info.sdkStatus, 'available');
  assert.deepEqual(info.skillBudget, {
    totalSkills: 2,
    totalChars: 'Alpha skill summary'.length + 'Beta skill summary'.length,
    budgetChars: 15000,
    exceeded: false,
  });

  const degradedCtx = { get: () => undefined };
  assert.equal(isDshRuntimeAvailable(degradedCtx), false);
  const degraded = createDshControlPlaneInfo(degradedCtx, {
    getUpdateStatus: () => { throw new Error('updater error'); },
    skillDirectories: [],
    homeDir: path.join(skillRoot, 'empty-home'),
  })();
  assert.equal(degraded.runtimeMode, 'local-checkout');
  assert.equal(degraded.autoUpdateEnabled, false);
  assert.equal(degraded.sdkAvailable, false);
  assert.equal(degraded.sdkStatus, 'unavailable');
  assert.equal('skillBudget' in degraded, false);
});

test('DSH startRuntime wires getControlPlaneInfo into heartbeat payload with skillBudget and runtime availability', async (t) => {
  const skillRoot = makeSkillFixture(t);
  const heartbeats = [];
  const firstHeartbeat = Promise.withResolvers();
  const ctx = {
    agents: { create: async () => ({}) },
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
  };
  const runtime = startRuntime(ctx, {
    env: {},
    hubUrl: 'https://hub.example.test',
    hostId: 'dsh-test-host',
    hostToken: 'fixture-token',
    preventSleep: false,
    skillDirectories: [skillRoot],
    getUpdateStatus: () => ({ managed: true, mode: 'http' }),
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/api/hosts/heartbeat') && init?.method === 'POST') {
        const parsed = JSON.parse(init.body);
        heartbeats.push(parsed);
        firstHeartbeat.resolve(parsed);
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    azureAuthOptions: { execute: async () => '[]' },
    githubAuthOptions: { execute: async () => '{"hosts":{}}' },
  });
  t.after(() => runtime.stop());

  if (heartbeats.length === 0) await runtime.bridge.sendHeartbeat();
  const body = heartbeats[0] || await firstHeartbeat.promise;
  const cp = body.controlPlane;
  assert.equal(cp.runtimeMode, 'http-release');
  assert.equal(cp.autoUpdateEnabled, true);
  assert.equal(cp.sdkAvailable, true);
  assert.equal(cp.sdkStatus, 'available');
  assert.deepEqual(cp.skillBudget, {
    totalSkills: 2,
    totalChars: 'Alpha skill summary'.length + 'Beta skill summary'.length,
    budgetChars: 15000,
    exceeded: false,
  });
});
