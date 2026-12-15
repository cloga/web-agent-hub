'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { sendToGroup } = require('../src/lib/webPubSub');
const { WireSocket, negotiateResponse } = require('./helpers/pubsub-wire');
const { startProbe, readProbe, acceptReceipt } = require('../src/lib/protocolLive');

const sha = 'a'.repeat(40);
const hostId = 'worker';
function req(headers = {}, body = {}, runId = '') {
  return { headers: new Headers(headers), params: { hostId, runId }, json: async () => body };
}
async function setup(t, adapterType) {
  const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
  const store = new MemoryStore();
  await store.upsertHost({hostId, adapterType});
  const env = { HUB_SESSION_SECRET: 'test-secret-for-protocol-live-only', HUB_MEMBERS_JSON: JSON.stringify([
    {memberId: 'owner', role: 'owner'}, {memberId: 'reader', role: 'family'},
  ]), HUB_HOST_TOKENS_JSON: JSON.stringify({worker:'fixture-token', another:'other-token'}) };
  const cookie = (id) => buildSessionCookie(signSessionToken(id, env)).split(';')[0];
  const owner = {cookie:cookie('owner')};
  const opts = {store, env};
  const receipts = [], sends = [], business = [];
  const bridge = new WebAgentHubBridge({ hostId, hostToken:'fixture-token', adapterType, version:'0.3.2',
    hubUrl:'https://hub.invalid', WebSocketImpl:WireSocket,
    runner:{runTurn: () => business.push('runner')}, executeHostPrMergeImpl: () => business.push('merge'),
    fetchImpl:async (url, options) => {
      if (url === 'https://hub.invalid/api/pubsub/negotiate') return negotiateResponse();
      const body = JSON.parse(options.body);
      assert.equal(url, `https://hub.invalid/api/hosts/worker/protocol-probes/${body.runId}/receipt`);
      const result = await acceptReceipt(req(options.headers, body, body.runId), opts);
      receipts.push({body, result});
      return {ok:result.status === 200, status:result.status};
    },
  });
  await bridge._connect();
  const previous = process.env.WEB_PUBSUB_CONNECTION_STRING;
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://wire.invalid;AccessKey=test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = previous;
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).origin, 'https://wire.invalid');
    sends.push({url, init}); return {ok:true,status:202};
  });
  const group = (message) => sendToGroup({group:'host:worker', message});
  const start = () => startProbe(req(owner, {dryRun:true,targetDeploymentCommit:sha}), opts);
  const read = (runId) => readProbe(req(owner, {}, runId), opts);
  return {bridge, sends, receipts, start, read, group, opts, owner, reader:{cookie:cookie('reader')}, business};
}

for (const adapterType of ['copilot-cli','dsh']) test(`${adapterType}: only a targeted server frame produces an authenticated protocol_live receipt`, async t => {
  const f = await setup(t, adapterType);
  const start = await f.start();
  assert.equal(start.status, 202);
  const {runId} = start.jsonBody;
  const [send] = f.sends;
  const env = JSON.parse(send.init.body);
  assert.equal(env.type,'host.protocol_probe');
  assert.equal(env.payload.runId,runId);
  assert.equal((await f.read(runId)).jsonBody.status,'pending');
  assert.equal((await f.start()).status,409, 'an unfinished challenge may not be displaced');
  await f.group({...env, from:'server'});
  const [, group] = f.sends;
  await f.bridge.ws.deliver(group.url, group.init, hostId);
  await f.bridge.handleEnvelope(env, {fromHub:true}); // authenticated HTTP fallback is NOT the WS path
  assert.equal(f.receipts.length, 0);
  for (const patch of [{hostId:'another'}, {payload:{...env.payload, dryRun:false}},
    {payload:{...env.payload, expiresAt:'1970-01-01T00:00:00Z'}}]) {
    await f.bridge.ws.deliver(send.url, {...send.init,body:JSON.stringify({...env,...patch})},hostId);
  }
  assert.equal(f.receipts.length, 0);
  await f.bridge.ws.deliver(send.url, send.init, hostId);
  assert.equal(f.receipts[0]?.result.status,200);
  const result = (await f.read(runId)).jsonBody;
  assert.deepEqual([result.status,result.track,result.hostId,result.adapterType,result.adapterVersion,result.dryRun],
    ['passed','protocol_live',hostId,adapterType,'0.3.2',true]);
  assert.equal(result.targetDeploymentCommit,sha);
  assert.equal(result.deploymentCommitIndependentlyObserved,false);
  assert.ok(result.latencyMs >= 0);
  assert.ok(!JSON.stringify(result).includes(env.payload.nonce));
  const auth = {'x-hub-host-id':hostId,'x-hub-host-token':'fixture-token'};
  const replay = req(auth, f.receipts[0].body, runId);
  assert.equal((await acceptReceipt(replay,f.opts)).status,409);
  assert.deepEqual((await f.read(runId)).jsonBody,result, 'replays cannot refresh the observation');
  const next = await f.start();
  assert.notEqual(next.jsonBody.runId,runId);
  assert.equal((await acceptReceipt(replay,f.opts)).status,409);
  assert.equal((await f.read(runId)).status,404);
  assert.equal((await f.read(next.jsonBody.runId)).jsonBody.status,'pending');
  assert.deepEqual(f.business,[]);
  assert.equal(f.opts.store.sessions.size + f.opts.store.workOrders.size + f.opts.store.pendingTurns.size,0);
});

test('owner only; no receipt on wrong credential, scope, nonce, target, run or deadline', async t => {
  const f = await setup(t, 'dsh');
  for (const header of [{}, f.reader]) assert.ok((await startProbe(req(header),f.opts)).status >= 400);
  assert.equal((await startProbe(req(f.owner,{dryRun:false,targetDeploymentCommit:sha}),f.opts)).status,400);
  const {runId} = (await f.start()).jsonBody;
  const env = JSON.parse(f.sends[0].init.body);
  const auth = {'x-hub-host-id':hostId,'x-hub-host-token':'fixture-token'};
  const body = {...env.payload, hostId, adapterType:'dsh',adapterVersion:'0.3.2'};
  for (const [headers, fields, pathId, overrides] of [
    [{}, {},runId,{}], [{'x-hub-host-id':'another','x-hub-host-token':'other-token'}, {},runId,{}],
    [auth,{nonce:'bad'},runId,{}], [auth,{targetDeploymentCommit:'b'.repeat(40)},runId,{}],
    [auth,{track:'api_live'},runId,{}], [auth,{dryRun:false},runId,{}], [auth,{},'mismatch',{}],
    [auth,{hostId:'another'},runId,{}], [auth,{adapterType:'copilot-cli'},runId,{}],
    [auth,{},runId,{now:()=>Date.parse(body.expiresAt)+1}],
  ]) assert.ok((await acceptReceipt(req(headers,{...body,...fields},pathId),{...f.opts,...overrides})).status >= 400);
  assert.equal((await f.read(runId)).jsonBody.status,'pending');
  assert.equal((await readProbe(req(f.owner,{},runId),{...f.opts,now:()=>Date.parse(body.expiresAt)+1})).jsonBody.status,'expired');
  assert.ok((await readProbe(req(f.reader,{},runId),f.opts)).status >= 400);
});

test('missing transport or thrown send never becomes a passing observation', async t => {
  const f = await setup(t, 'dsh');
  for (const sendToUser of [async () => ({sent:false}), async () => { throw new Error('test failure'); }]) {
    const failed = await startProbe(req(f.owner,{dryRun:true,targetDeploymentCommit:sha}),{...f.opts,sendToUser});
    assert.equal(failed.status,502);
    assert.equal((await f.read(failed.jsonBody.runId)).jsonBody.status,'send_failed');
  }
  assert.deepEqual(f.receipts,[]);
});
