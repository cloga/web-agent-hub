import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLiveE2eProbes } from '../run-live-e2e-probes.mjs';

const origin = 'https://hub.invalid';
const deployedCommit = 'a'.repeat(40);
const checkedAt = '2026-12-16T00:00:00.000Z';
const order = (probeTrack) => ({ deployedCommit, roomId: 'room', workOrderId: probeTrack, probeTrack,
  stage: 'deployed', ...(probeTrack === 'protocol_live' ? { hostId: 'worker' } : {}) });
const receipt = { runId: 'run-1', hostId: 'worker', adapterType: 'dsh', track: 'protocol_live',
  dryRun: true, targetDeploymentCommit: deployedCommit };

function fixture(orders, { health = () => deployedCommit, poll = () => ({ ...receipt, status: 'passed', receivedAt: checkedAt }),
  refused = false, paged = false, auth = 'deploy' } = {}) {
  const calls = [], writes = [];
  let healthReads = 0, polls = 0;
  const fetchImpl = async (url, init) => {
    assert.equal(url.origin, origin);
    assert.equal(init.redirect, 'error');
    const body = init.body && JSON.parse(init.body);
    calls.push({ path: url.pathname, method: init.method, body });
    if (url.pathname === '/api/health') {
      assert.equal(init.headers['x-hub-deploy-token'] || init.headers.cookie, undefined);
      return Response.json({ service: 'web-agent-hub-api', ok: true, deployedCommit: health(++healthReads) });
    }
    if (!init.headers['x-hub-deploy-token'] && !init.headers.cookie) return Response.json({}, { status: 403 });
    if (auth === 'owner') assert.equal(init.headers.cookie, 'hub_session=signed-session');
    else assert.equal(init.headers['x-hub-deploy-token'], 'deploy-key');
    if (url.pathname === '/api/live-e2e/pending') {
      assert.equal(url.searchParams.get('deployedCommit'), deployedCommit);
      if (paged && !url.searchParams.has('cursor')) return Response.json({ deployedCommit, pending: [], nextCursor: 'room:last' });
      return Response.json({ deployedCommit, pending: orders, nextCursor: null });
    }
    if (url.pathname === '/api/hosts/worker/protocol-probes') {
      assert.deepEqual(body, { dryRun: true, targetDeploymentCommit: deployedCommit, roomId: 'room', workOrderId: 'protocol_live' });
      return Response.json({ ...receipt, status: 'pending' }, { status: 202 });
    }
    if (url.pathname === '/api/hosts/worker/protocol-probes/run-1') return Response.json(poll(++polls));
    if (url.pathname === '/api/live-e2e/report') {
      writes.push(...body.results);
      return Response.json({ results: body.results.map(({ roomId, workOrderId, outcome }) => ({
        roomId, workOrderId, status: refused ? 409 : 200, stage: outcome,
      })) });
    }
    throw new Error('Unexpected request.');
  };
  const options = { origin, deployedCommit, fetchImpl, sleep: async () => {},
    env: auth === 'owner' ? { HUB_OWNER_TOKEN: 'signed-session' } : { HUB_DEPLOY_PROBE_TOKEN: 'deploy-key' } };
  return { calls, writes, options };
}

test('pinned health, empty-page continuation, authenticated smoke, browser coverage and correlated receipt', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'live-probes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'ux.json');
  const webReport = { schemaVersion: 1, mode: 'live', status: 'pass', target: `${origin}/`, deployedCommit,
    viewports: [[390, 844], [1280, 800]].map(([width, height]) => ({
      width, height, findings: [], snapshots: [{ state: 'live', metrics: { controls: 2, textSamples: 4 } }],
    })) };
  await writeFile(file, JSON.stringify(webReport));
  const f = fixture(['api_live', 'web_live', 'protocol_live', 'canary_observation'].map(order), {
    auth: 'owner', paged: true, poll: (attempt) => attempt === 1 ? { ...receipt, status: 'pending' }
      : { ...receipt, status: 'passed', receivedAt: checkedAt },
  });
  const result = await runLiveE2eProbes({ ...f.options, webProbeReport: file });
  assert.deepEqual(result.results.map((item) => [item.probeTrack, item.stage]), [
    ['api_live', 'live_verified'], ['web_live', 'live_verified'], ['protocol_live', 'live_verified'],
  ]);
  assert.deepEqual(result.deferredCanaries, ['room:canary_observation']);
  assert.equal(f.writes[2].probeRunId, receipt.runId);
  assert.equal(f.writes[2].checkedAt, checkedAt);

  for (const patch of [{ deployedCommit: 'b'.repeat(40) }, { viewports: webReport.viewports.slice(0, 1) },
    { status: 'fail' }, { target: 'https://wrong.invalid/' }]) {
    await writeFile(file, JSON.stringify({ ...webReport, ...patch }));
    const bad = fixture([order('web_live')]);
    await runLiveE2eProbes({ ...bad.options, webProbeReport: file });
    assert.equal(bad.writes[0].outcome, 'live_failed');
  }
});

test('timeout, bad receipts and transport failures write a failure, never a fabricated pass', async () => {
  for (const [poll, evidence] of [
    [() => ({ ...receipt, status: 'pending' }), /timed out/],
    [() => ({ ...receipt, dryRun: false, status: 'passed', receivedAt: checkedAt }), /did not match/],
    [() => { throw new Error('private upstream error'); }, /Probe request failed/],
  ]) {
    const f = fixture([order('protocol_live')], { poll });
    await runLiveE2eProbes(f.options);
    assert.equal(f.writes[0].outcome, 'live_failed');
    assert.match(f.writes[0].probeEvidence, evidence);
    assert.ok(!f.writes[0].probeRunId);
  }
});

test('mismatched deployment and dry-run never write; rejected writeback cannot report success', async () => {
  for (const changeAt of [1, 3]) {
    const f = fixture([order('api_live')], { health: (read) => read < changeAt ? deployedCommit : 'b'.repeat(40) });
    await assert.rejects(runLiveE2eProbes(f.options), /did not confirm/);
    assert.deepEqual(f.writes, []);
    assert.ok(f.calls.every(({ method }) => method === 'GET'));
  }
  const dry = fixture([order('protocol_live')]);
  assert.deepEqual((await runLiveE2eProbes({ ...dry.options, dryRun: true })).results, []);
  assert.ok(dry.calls.every(({ method }) => method === 'GET'));
  const refused = fixture([order('api_live')], { refused: true });
  await assert.rejects(runLiveE2eProbes(refused.options), /did not accept/);
});
