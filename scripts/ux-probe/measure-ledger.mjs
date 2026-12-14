import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { cpus, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { launchBrowser } from './browser.mjs';
import { serveLocalSite } from './local-site.mjs';

const require = createRequire(import.meta.url);
const root = process.argv[2] ? resolve(process.argv[2]) : undefined;
const fromApi = (path) => require(root ? join(root, 'api', 'src', path) : `../../api/src/${path}`);
const Module = require('node:module');
const load = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : load.call(this, name, ...args);
};
const { handleSuperMasterWorkOrders } = fromApi('functions/superMaster');
const { MemoryStore, resetStoreForTest } = fromApi('lib/store');
const { buildSessionCookie, signSessionToken } = fromApi('lib/auth');
Module._load = load;

const member = { memberId: 'benchmark', role: 'family', allowedHosts: ['shared'] };
process.env.NODE_ENV = 'test';
delete process.env.HUB_STORAGE_CONNECTION_STRING;
process.env.HUB_MEMBERS_JSON = JSON.stringify([member]);
process.env.HUB_SESSION_SECRET = randomBytes(32).toString('hex');
const cookie = buildSessionCookie(signSessionToken(member.memberId), { secure: false }).split(';')[0];
const metric = () => ({ requests: 0, listCalls: 0, rows: 0, bytes: 0 });
let measurement = metric();
class CountingStore extends MemoryStore {
  async listWorkOrders(...args) {
    const orders = await super.listWorkOrders(...args);
    measurement.listCalls++;
    measurement.rows += orders.length;
    return orders;
  }
}
const store = new CountingStore();
resetStoreForTest(store);
const createdAt = '2026-01-01T00:00:00.000Z';
for (let r = 0; r < 5; r++) {
  const sessionId = `bench-${r}`;
  await store.createSession({ sessionId, memberId: member.memberId, kind: 'room' });
  for (let i = 0; i < 2000; i++) {
    await store.createWorkOrder(sessionId, {
      workOrderId: `history-${r}-${String(i).padStart(4, '0')}`, title: `Synthetic history ${r}/${i}`,
      createdAt, status: 'completed', verificationStatus: 'verified',
      targetHostId: i % 10 === 0 ? 'private' : 'shared', resultPreview: 'Synthetic evidence. '.repeat(20),
    });
  }
  for (let i = 0; i < 20; i++) {
    await store.createWorkOrder(sessionId, {
      workOrderId: `open-${r}-${i}`, title: `Synthetic current ${r}/${i}`, createdAt,
      status: i % 2 === 0 ? 'blocked' : 'running', pendingHumanApproval: i % 2 === 0,
      targetHostId: i === 0 ? 'private' : 'shared',
    });
  }
}

const local = await serveLocalSite({ root: root && join(root, 'web'), async handleRequest(path, req, res) {
  if (path !== '/api/super-master/work-orders') return false;
  assert.ok(req.headers.cookie === cookie, 'Expected synthetic benchmark session');
  const response = await handleSuperMasterWorkOrders({ url: new URL(req.url, local.url).href, headers: req.headers }, console);
  const payload = JSON.stringify(response.jsonBody);
  measurement.requests++;
  measurement.bytes += Buffer.byteLength(payload);
  res.writeHead(response.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(payload);
  return true;
} });

let browser;
try {
  browser = await launchBrowser();
  const samples = [];
  for (let i = 0; i < 33; i++) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
    });
    try {
      await context.addCookies([{ name: cookie.split('=')[0], value: cookie.slice(cookie.indexOf('=') + 1), url: local.url }]);
      const page = await context.newPage();
      await page.route('**/*', (route) => new URL(route.request().url()).origin === local.url ? route.continue() : route.abort());
      await page.goto(local.url);
      measurement = metric();
      const result = await page.evaluate(async (member) => {
        const app = window.uxFixture;
        app.state.member = member;
        app.showApp();
        const started = performance.now();
        return Promise.race([
          (async () => {
            await app.openSuperMasterLedgerModal();
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const error = document.querySelector('#sm-ledger-error');
            if (!error?.classList.contains('hidden')) throw new Error(error?.textContent || 'Ledger failed');
            const count = document.querySelector('#inbox-tab-needs_decision .inbox-count')?.textContent;
            if (count !== '45' || !document.querySelector('[data-ledger-wo-id^="open-"]')) {
              throw new Error('Expected 45 authorized decisions and a visible task');
            }
            const elapsedMs = performance.now() - started;
            return { elapsedMs: Math.min(elapsedMs, 3000), censored: elapsedMs > 3000 };
          })(),
          new Promise((resolve) => setTimeout(() => resolve({ elapsedMs: 3000, censored: true }), 3000)),
        ]);
      }, member);
      if (i >= 3) samples.push({ ...result, ...measurement });
    } finally {
      await context.close();
    }
  }
  assert.deepEqual(local.unexpected, []);
  const p95 = (key) => samples.map((sample) => sample[key]).sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
  console.log(JSON.stringify({
    environment: { platform: platform(), release: release(), cpu: cpus()[0].model, node: process.version, browser: browser.version() },
    storage: 'MemoryStore (no Azure service latency or query metrics)',
    fixture: { history: 10000, current: 100, visible: 9095, needsDecision: 45, viewportWidth: 390 },
    warmups: 3, count: samples.length, censoredAtMs: 3000, censoredCount: samples.filter((sample) => sample.censored).length,
    p95: Object.fromEntries(['elapsedMs', 'requests', 'listCalls', 'rows', 'bytes'].map((key) => [key, p95(key)])),
    samples,
  }));
  if (!root) {
    assert.ok(samples.every(({ requests }) => requests === 1), 'First-screen HTTP request budget is exactly one');
    assert.ok(p95('elapsedMs') <= 2000, 'Local synthetic first-screen P95 exceeds 2 seconds');
  }
} finally {
  await browser?.close();
  await local.close();
}
