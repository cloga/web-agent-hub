#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchLiveJson, fullCommit, verifyLiveDeployment } from './live-deployment.mjs';

const tracks = ['web_live', 'api_live', 'protocol_live', 'canary_observation'];
const id = (value) => typeof value === 'string' && value.length <= 64 && !!value && !/[^a-z0-9._-]/i.test(value);
const targetOf = ({ roomId, workOrderId }) => `${roomId}:${workOrderId}`;
const pendingPath = (commit) => `/api/live-e2e/pending?deployedCommit=${commit}`;
const MAX_PAGES = 200;
const REPORT_BATCH = 25;

async function loadPending(request, deployedCommit) {
  const pending = new Map();
  const seen = new Set();
  let cursor = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const path = `${pendingPath(deployedCommit)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const value = await request(path);
    if (value?.deployedCommit !== deployedCommit || !Array.isArray(value.pending) || value.pending.length > 50
      || (value.nextCursor !== null && (typeof value.nextCursor !== 'string'
        || value.nextCursor.split(':').length !== 2 || !value.nextCursor.split(':').every(id) || seen.has(value.nextCursor)))) {
      throw new Error('Invalid live E2E pending page.');
    }
    for (const order of value.pending) {
      if (!id(order?.roomId) || !id(order.workOrderId) || order.deployedCommit !== deployedCommit
        || !tracks.includes(order.probeTrack) || !['deployed', 'live_failed'].includes(order.stage)
        || pending.has(targetOf(order))) throw new Error('Invalid live E2E pending order.');
      pending.set(targetOf(order), order);
    }
    cursor = value.nextCursor;
    if (!cursor) return [...pending.values()];
    seen.add(cursor);
  }
  throw new Error('Live E2E pending enumeration exceeded the page budget.');
}

async function checkWeb(reportPath, origin, deployedCommit) {
  if (!reportPath) throw new Error('No commit-bound browser report was supplied.');
  let report;
  let target;
  try {
    report = JSON.parse(await readFile(reportPath, 'utf8'));
    target = new URL(report.target);
  } catch {
    throw new Error('Browser report could not be read or has no valid target.');
  }
  if (target.origin !== origin || report.schemaVersion !== 1 || report.mode !== 'live'
    || report.deployedCommit !== deployedCommit) throw new Error('Browser report origin or deployment commit did not match.');
  const expected = [[390, 844], [1280, 800]];
  if (report.status !== 'pass' || report.fatalError || !Array.isArray(report.viewports) || report.viewports.length !== expected.length
    || !expected.every(([width, height]) => report.viewports.some((viewport) => viewport?.width === width && viewport.height === height
      && Array.isArray(viewport.findings) && viewport.findings.every((finding) => ['warning', 'info'].includes(finding?.severity))
      && Array.isArray(viewport.snapshots) && viewport.snapshots.some((snapshot) =>
        snapshot?.state === 'live' && snapshot.metrics?.controls > 0 && snapshot.metrics?.textSamples > 0)))) {
    throw new Error('Browser report failed or lacked mobile and desktop coverage.');
  }
  return { probeEvidence: 'Commit-bound public UX report passed at 390px and 1280px.' };
}

async function checkProtocol(order, request, sleep) {
  if (!id(order.hostId)) throw new Error('No bound protocol probe host.');
  const path = `/api/hosts/${encodeURIComponent(order.hostId)}/protocol-probes`;
  const signal = AbortSignal.timeout(65000);
  const started = await request(path, { expected: 202, signal, body: {
    dryRun: true, targetDeploymentCommit: order.deployedCommit, roomId: order.roomId, workOrderId: order.workOrderId,
  } });
  const matches = (receipt, runId) => receipt?.runId === runId && receipt.hostId === order.hostId
    && receipt.track === 'protocol_live' && receipt.dryRun === true && receipt.targetDeploymentCommit === order.deployedCommit
    && ['dsh', 'copilot-cli'].includes(receipt.adapterType) && receipt.adapterType === started.adapterType;
  if (!id(started?.runId) || !matches(started, started.runId) || started.status !== 'pending') {
    throw new Error('Protocol probe start did not match the requested host and commit.');
  }
  // GET the probe status; /receipt is the host-authenticated callback, not the polling route.
  for (let attempt = 0; attempt < 16; attempt++) {
    const receipt = await request(`${path}/${started.runId}`, { signal });
    if (!matches(receipt, started.runId)) throw new Error('Protocol receipt did not match the probe run, host and commit.');
    if (receipt.status === 'passed' && Number.isFinite(Date.parse(receipt.receivedAt))) {
      return { probeRunId: started.runId, checkedAt: new Date(receipt.receivedAt).toISOString(),
        probeEvidence: `Authenticated ${receipt.adapterType} dry-run receipt; host ${order.hostId}; run ${started.runId}.` };
    }
    if (receipt.status !== 'pending') throw new Error('Protocol probe ended without a passing receipt.');
    if (attempt < 15) await sleep(4000, undefined, { signal });
  }
  throw new Error('Protocol probe receipt timed out.');
}

export async function runLiveE2eProbes({ origin, deployedCommit, webProbeReport, dryRun = false, env = process.env,
  fetchImpl = globalThis.fetch, sleep = delay }) {
  const url = new URL(origin);
  const insecure = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!insecure && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || !fullCommit(deployedCommit)) throw new Error('Expected an HTTPS Hub origin and a full deployed commit.');
  deployedCommit = deployedCommit.toLowerCase();
  const headers = env.HUB_DEPLOY_PROBE_TOKEN ? { 'x-hub-deploy-token': env.HUB_DEPLOY_PROBE_TOKEN }
    : env.HUB_OWNER_TOKEN ? { cookie: `hub_session=${encodeURIComponent(env.HUB_OWNER_TOKEN)}` } : null;
  if (!headers) throw new Error('Set HUB_DEPLOY_PROBE_TOKEN or HUB_OWNER_TOKEN.');
  const rawRequest = (path, options) => fetchLiveJson(url.origin, path, { fetchImpl, ...options });
  const request = (path, options) => rawRequest(path, { headers, ...options });
  const verify = () => verifyLiveDeployment(url.origin, deployedCommit, fetchImpl);
  await verify();
  const pending = await loadPending(request, deployedCommit);
  const deferredCanaries = pending.filter((order) => order.probeTrack === 'canary_observation').map(targetOf);
  if (dryRun) return { deployedCommit, dryRun, pending, deferredCanaries, results: [] };
  const results = [];
  const shared = new Map();
  const queue = [];
  const flush = async () => {
    if (!queue.length) return;
    await verify();
    const response = await request('/api/live-e2e/report', { body: { results: queue } });
    if (!Array.isArray(response?.results) || response.results.length !== queue.length
      || response.results.some((item, index) => !item || targetOf(item) !== targetOf(queue[index])
        || item.status !== 200 || !['live_verified', 'live_failed'].includes(item.stage)
        || (queue[index].outcome === 'live_verified' && item.stage !== 'live_verified'))) {
      throw new Error('Hub did not accept all live E2E report entries.');
    }
    results.push(...queue.map((report, index) => ({ ...report, stage: response.results[index].stage })));
    queue.length = 0;
  };
  for (const order of pending) {
    const { roomId, workOrderId, probeTrack } = order;
    if (probeTrack === 'canary_observation') continue;
    if (probeTrack === 'protocol_live' || !shared.has(probeTrack)) await verify();
    let result;
    try {
      if (probeTrack === 'protocol_live') {
        result = await checkProtocol(order, request, sleep);
      } else {
        if (!shared.has(probeTrack)) {
          shared.set(probeTrack, (async () => {
            if (probeTrack === 'web_live') return checkWeb(webProbeReport, url.origin, deployedCommit);
            // Enumeration already exercised authenticated storage reads. Confirm the same route rejects anonymous calls.
            await rawRequest(pendingPath(deployedCommit), { expected: 403 });
            return { probeEvidence: 'Live health and authenticated pending ledger read passed; anonymous access denied.' };
          })());
        }
        result = await shared.get(probeTrack);
      }
      result = { ...result, outcome: 'live_verified' };
    } catch (error) {
      result = { outcome: 'live_failed', probeEvidence: error.name === 'AbortError' ? 'Probe timed out.' : error.message };
    }
    queue.push({ roomId, workOrderId, probeTrack, deployedCommit, checkedAt: new Date().toISOString(), ...result });
    // The host ledger holds a single run per host. Commit its receipt before starting another run.
    if (probeTrack === 'protocol_live' || queue.length === REPORT_BATCH) await flush();
  }
  await flush();
  return { deployedCommit, dryRun, deferredCanaries, results };
}

async function main() {
  const { values } = parseArgs({ options: {
    origin: { type: 'string' }, 'deployed-commit': { type: 'string' }, 'web-probe-report': { type: 'string' },
    'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/run-live-e2e-probes.mjs --origin https://hub.example.com --deployed-commit <sha> [--web-probe-report report.json] [--dry-run]');
    return;
  }
  const result = await runLiveE2eProbes({ origin: values.origin, deployedCommit: values['deployed-commit'],
    webProbeReport: values['web-probe-report'], dryRun: values['dry-run'] });
  console.log(JSON.stringify(result, null, 2));
  if (result.results.some((report) => report.outcome === 'live_failed')) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`[live-e2e] ${error.message}`); process.exitCode = 1; });
}
