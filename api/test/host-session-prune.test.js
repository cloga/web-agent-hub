'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const sent = [];
const origLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === '@azure/functions') return { app: { http() {} } };
  if (name === '../lib/webPubSub') {
    return {
      sendToUser: async (arg) => {
        sent.push(arg);
        return { sent: true };
      },
    };
  }
  return origLoad.call(this, name, ...args);
};
const { signSessionToken, sha256Hex } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const {
  handleStartHostPruneSessions,
  handleGetHostPruneSessions,
  handleHostPruneSessionsResult,
} = require('../src/functions/hostSessionPrune');
Module._load = origLoad;

function makeAuthReq(memberId, body = null, { method = 'POST', params = {} } = {}) {
  return {
    method,
    params,
    headers: { cookie: `hub_session=${signSessionToken(memberId)}`, 'content-type': 'application/json' },
    async json() {
      return body;
    },
  };
}

function makeHostReq(hostToken, body, params = {}) {
  return {
    method: 'POST',
    params,
    headers: {
      authorization: `Bearer ${hostToken}`,
      'x-hub-host-id': params.hostId || '',
      'content-type': 'application/json',
    },
    async json() {
      return body;
    },
  };
}

test('host prune-sessions API dispatches with favorite/active exemptions, fails closed on favorite read error, and records host result', async (t) => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'test-prune-secret';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner-1', name: 'Owner', role: 'owner' },
    { memberId: 'kid-1', name: 'Kid', role: 'kid' },
  ]);

  const store = new MemoryStore();
  resetStoreForTest(store);
  sent.length = 0;

  t.after(() => {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  });

  const hostToken = `ht_${crypto.randomBytes(12).toString('hex')}`;
  await store.saveAgentNode({
    agentId: 'home-copilot',
    displayName: 'Home Copilot',
    adapterType: 'copilot-cli',
    tokenHash: `sha256:${sha256Hex(hostToken)}`,
    allowedMembers: ['owner-1', 'kid-1'],
  });
  await store.upsertHost({
    hostId: 'home-copilot',
    displayName: 'Home Copilot',
    adapterType: 'copilot-cli',
    status: 'online',
    activeSessionIds: ['native-running-1'],
    localSessionCount: 14491,
    capabilities: { sessionPrune: true },
  });

  const favSession = await store.createSession({
    memberId: 'owner-1',
    hostId: 'home-copilot',
    workspaceId: 'ws-1',
    dshSessionId: 'native-fav-hub',
    title: 'Important',
  });
  await store.saveSessionFavorites('owner-1', 0, [
    { key: JSON.stringify([favSession.sessionId]), sessionId: favSession.sessionId },
    { key: JSON.stringify(['home-copilot', 'native-fav-direct']) },
  ]);

  // Non-owner must be forbidden.
  const forbidden = await handleStartHostPruneSessions(makeAuthReq('kid-1', { dryRun: true }, { params: { hostId: 'home-copilot' } }));
  assert.equal(forbidden.status, 403);

  // Fail-closed when favorites read throws.
  const origGetFav = store.getSessionFavorites.bind(store);
  store.getSessionFavorites = async () => { throw new Error('table timeout'); };
  const failClosed = await handleStartHostPruneSessions(makeAuthReq('owner-1', { dryRun: false }, { params: { hostId: 'home-copilot' } }));
  assert.equal(failClosed.status, 503);
  assert.equal(sent.length, 0);
  store.getSessionFavorites = origGetFav;

  // Normal start dispatches host.prune_sessions with both Hub and native favorite exemptions.
  const startRes = await handleStartHostPruneSessions(makeAuthReq('owner-1', { dryRun: true }, { params: { hostId: 'home-copilot' } }));
  assert.equal(startRes.status, 202);
  const opId = startRes.jsonBody.operation.operationId;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.type, 'host.prune_sessions');
  const payload = sent[0].message.payload;
  assert.equal(payload.operationId, opId);
  assert.equal(payload.dryRun, true);
  assert.ok(payload.exemptSessionIds.includes('native-fav-hub'));
  assert.ok(payload.exemptSessionIds.includes('native-fav-direct'));
  assert.ok(payload.activeSessionIds.includes('native-running-1'));

  // Concurrent second operation on same host is rejected with 409 HOST_BUSY.
  const dup = await handleStartHostPruneSessions(makeAuthReq('owner-1', { dryRun: true }, { params: { hostId: 'home-copilot' } }));
  assert.equal(dup.status, 409);

  // Host reports result.
  const resultRes = await handleHostPruneSessionsResult(makeHostReq(hostToken, {
    status: 'succeeded',
    result: {
      supported: true,
      dryRun: true,
      totalCount: 14491,
      candidateCount: 12000,
      emptyCount: 10000,
      staleCount: 2000,
      exemptCount: 2491,
      reclaimableBytes: 12 * 1024 * 1024 * 1024,
      batchLimit: 500,
      truncated: true,
    },
  }, { hostId: 'home-copilot', operationId: opId }));
  assert.equal(resultRes.status, 200);

  // Owner polls operation and sees sanitized result.
  const pollRes = await handleGetHostPruneSessions(makeAuthReq('owner-1', null, {
    method: 'GET',
    params: { hostId: 'home-copilot', operationId: opId },
  }));
  assert.equal(pollRes.status, 200);
  assert.equal(pollRes.jsonBody.operation.status, 'succeeded');
  assert.equal(pollRes.jsonBody.operation.result.candidateCount, 12000);
});

test('HubHostPruneUI formats dry-run preview and cleanup results cleanly', () => {
  const code = fs.readFileSync(path.join(__dirname, '../../web/host-prune-ui.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  const { formatBytes, formatPruneSummary } = sandbox.window.HubHostPruneUI;
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(2 * 1024 * 1024 * 1024), '2.00 GB');
  const dryText = formatPruneSummary({
    supported: true,
    dryRun: true,
    maxAgeDays: 30,
    totalCount: 14491,
    candidateCount: 12000,
    emptyCount: 10000,
    staleCount: 2000,
    exemptCount: 2491,
    reclaimableBytes: 1024 * 1024 * 1024,
    batchLimit: 500,
    truncated: true,
  });
  assert.match(dryText, /12,000/);
  assert.match(dryText, /1\.00 GB/);
  const execText = formatPruneSummary({
    supported: true,
    dryRun: false,
    deletedCount: 500,
    freedBytes: 512 * 1024 * 1024,
    remainingTotalCount: 13991,
    remainingCandidates: 11500,
    failedCount: 0,
  });
  assert.match(execText, /500/);
  assert.match(execText, /512\.0 MB/);
});
