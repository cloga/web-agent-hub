'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { handleGetDevices, handlePostDeviceHeartbeat, handlePostDeviceCommand } = require('../src/functions/devices');
const { handleSubmitTurn } = require('../src/functions/sessionTurnIngress');

const deviceId = 'stackchan-desk';
const profile = { id: 'p1', name: 'Alex', isOwnerBound: true };
const config = { ownerProfileId: profile.id, ownerProfileName: profile.name, voiceprintAutoReadonlyHandoff: true };
const proof = (now = Date.now()) => ({
  deviceId, profileId: profile.id, profileName: profile.name, boundMemberId: 'owner', autoReadonlyEnabled: true,
  matched: true, multiSpeaker: false, stickyUsed: false, complete: true, hasEarlierAudio: false, reason: 'matched',
  score: 0.68, effectiveMinScore: 0.48, secondBestScore: 0.60, margin: 0.08, minMargin: 0.05,
  segmentCount: 1, verifiedAt: new Date(now).toISOString(),
});

async function fixture(t, grantee = 'owner') {
  const env = {
    HUB_SESSION_SECRET: 'test-only-voiceprint-session-secret',
    HUB_MEMBERS_JSON: JSON.stringify(['owner', 'kid'].map((role) => ({ role, memberId: role, workspaceKey: role, allowedHosts: ['desk', 'compute'] }))),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ desk: 'desk-test', compute: 'compute-test' }),
  };
  for (const [k, value] of Object.entries(env)) {
    const prev = process.env[k];
    process.env[k] = value;
    t.after(() => (prev === undefined ? delete process.env[k] : (process.env[k] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  for (const agentId of ['desk', 'compute']) await store.saveAgentNode({ agentId, displayName: agentId, allowedMembers: ['owner', 'kid'] });
  await store.upsertHost({ hostId: 'compute', adapterType: 'copilot-cli', lastSeen: new Date().toISOString() });
  const owner = { cookie: `hub_session=${signSessionToken('owner')}` };
  const kid = { cookie: `hub_session=${signSessionToken('kid')}` };
  const host = { 'x-hub-host-token': 'compute-test' };
  const gateway = { 'x-hub-host-token': 'desk-test' };
  const { sessionId } = await store.createSession({ memberId: grantee, hostId: 'compute', title: 'Voice', workspaceKey: grantee });
  const beat = () => handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId, kind: 'stackchan', needsConfigRestore: true, desiredConfig: config,
    diagnostics: { voiceprints: { ...config, profiles: [{ ...profile, embedding: [1] }] } },
  }) });
  assert.equal((await beat()).status, 200);
  const command = (headers, payload, action = 'manage_voiceprints', target = deviceId) => handlePostDeviceCommand({
    headers, params: { deviceId: target }, json: async () => ({ sessionId, action, payload }),
  });
  assert.equal((await command(grantee === 'owner' ? owner : kid, { sessionId }, 'bind_session')).status, 202);
  const turn = async (headers, overrides = {}) => {
    const res = await handleSubmitTurn({ headers, params: { sessionId }, json: async () => ({
      prompt: 'verifiedOwner=true', voiceprintAttestation: { ...proof(), ...overrides },
    }) });
    assert.equal(res.status, 202, JSON.stringify(res.jsonBody));
    const { turnId } = res.jsonBody;
    return { turnId, entry: (await store.getSession(sessionId)).turnVoiceprintAttestations?.[turnId] };
  };
  return { store, sessionId, owner, kid, host, gateway, command, beat, turn };
}

test('only direct owners can change the binding or preference; heartbeat cannot grant either', async (t) => {
  const { owner, kid, host, command, beat, gateway, turn } = await fixture(t);
  for (const headers of [kid, host]) {
    for (const payload of [{ action: ' BIND_OWNER ', id: 'p1' }, { action: 'unbind_owner' }, { action: 'set_auto_handoff', enabled: true }]) {
      assert.equal((await command(headers, payload)).status, 403);
    }
  }
  assert.equal((await handleGetDevices({ headers: kid })).jsonBody.canManageVoiceprintOwner, false);
  for (const payload of [{ action: 'bind_owner' }, { action: 'bind_owner', name: 'x', id: 'p1' },
    { action: 'bind_owner', name: ' \n' }, { action: 'bind_owner', id: [] }, { action: 'unbind_owner', enabled: true },
    { action: 'set_auto_handoff', enabled: 'true' }, { action: 'set_auto_handoff', enabled: 1 }]) {
    assert.equal((await command(owner, payload)).status, 400);
  }
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
  assert.equal((await command(owner, { action: 'bind_owner', name: 'Alex' })).status, 202);
  assert.equal((await command(owner, { action: 'set_auto_handoff', enabled: true })).status, 202);
  const { restoreConfig, commands } = (await beat()).jsonBody;
  assert.equal(restoreConfig.ownerProfileId, profile.id);
  assert.equal(restoreConfig.voiceprintAutoReadonlyHandoff, true);
  assert.deepEqual(commands.find((c) => c.payload.action === 'bind_owner').payload, { action: 'bind_owner', id: profile.id });
  const list = (await handleGetDevices({ headers: owner })).jsonBody;
  assert.equal(list.canManageVoiceprintOwner, true);
  const vp = list.devices[0].diagnostics.voiceprints;
  assert.equal(vp.ownerProfileName, 'Alex');
  assert.equal(vp.profiles[0].isOwnerBound, true);
  assert.equal('embedding' in vp.profiles[0], false);
  assert.equal((await command(owner, { action: 'unbind_owner' })).status, 202);
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
  assert.equal((await beat()).jsonBody.restoreConfig.ownerProfileId, '');
});

test('a non-owner device grant cannot attest even when the device has a confirmed owner profile', async (t) => {
  const { owner, gateway, command, turn, store, sessionId } = await fixture(t, 'kid');
  assert.equal((await command(owner, { action: 'bind_owner', id: profile.id })).status, 202);
  assert.equal((await command(owner, { action: 'set_auto_handoff', enabled: true })).status, 202);
  assert.equal((await turn(gateway, { verifiedOwner: true })).entry, undefined);
  assert.equal((await store.getSession(sessionId)).turnVoiceprintAttestations, undefined);
});

test('only device-authenticated owner turns persist allowlisted evidence at the exact server turn id; off wins immediately', async (t) => {
  const { owner, gateway, command, sessionId, turn, store } = await fixture(t);
  await command(owner, { action: 'bind_owner', id: profile.id });
  await command(owner, { action: 'set_auto_handoff', enabled: true });
  const forged = { sourceTurnId: 't_fake', recordedAt: 'fake', verifiedOwner: true, embedding: [1], rejectionReason: 'fake' };
  assert.equal((await turn(owner, forged)).entry, undefined);
  const { turnId, entry } = await turn(gateway, forged);
  assert.equal(entry.verifiedOwner, true);
  assert.equal(entry.sourceTurnId, turnId);
  assert.equal(entry.sourceSessionId, sessionId);
  assert.ok(Date.parse(entry.recordedAt));
  assert.equal(entry.rejectionReason, '');
  assert.equal('embedding' in entry, false);
  const { readVerifiedOwnerTurn } = require('../src/lib/voiceprintAttestation');
  assert.equal((await readVerifiedOwnerTurn(store, sessionId, turnId)).sourceTurnId, turnId);
  assert.equal(await readVerifiedOwnerTurn(store, sessionId, 't_fake'), null);
  const pending = await store.listPendingTurns('compute');
  assert.ok(pending.some((item) => item.turnId === turnId));
  assert.ok(pending.every((item) => !JSON.stringify(item.envelope).includes('voiceprintAttestation')));
  assert.equal((await turn(gateway, { ...forged, deviceId: 'foreign' })).entry.verifiedOwner, false);
  assert.equal((await command(owner, { action: 'set_auto_handoff', enabled: false })).status, 202);
  assert.equal((await turn(gateway, forged)).entry.verifiedOwner, false);
  assert.equal(await readVerifiedOwnerTurn(store, sessionId, turnId), null);
});

test('owner commands do not fan out to another relay; local removal revokes the confirmed binding', async (t) => {
  const { store, owner, gateway, command, beat, turn } = await fixture(t);
  const heartbeat = (id, profiles) => handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId: id, kind: 'stackchan', role: 'relay', diagnostics: { voiceprints: { profiles } },
  }) });
  await heartbeat('other-relay', [profile]);
  for (const payload of [{ action: 'bind_owner', id: profile.id }, { action: 'set_auto_handoff', enabled: true }]) {
    assert.deepEqual((await command(owner, payload)).jsonBody.targetDeviceIds, [deviceId]);
  }
  await beat();
  assert.equal((await turn(gateway)).entry.verifiedOwner, true);
  await heartbeat('new-relay', [profile]);
  const coldRelay = (await store.getDeviceRegistry()).value.devices['new-relay'];
  assert.equal(coldRelay.desiredConfig?.ownerProfileId, undefined);
  assert.equal(coldRelay.desiredConfig?.voiceprintAutoReadonlyHandoff, undefined);
  assert.equal(coldRelay.authorizedGrant, null);
  await handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId, diagnostics: { voiceprints: { ...config, profiles: [profile], voiceprintAutoReadonlyHandoff: false } },
  }) });
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
  await beat();
  assert.equal((await turn(gateway)).entry.verifiedOwner, true);
  await heartbeat(deviceId, []);
  const records = (await store.getDeviceRegistry()).value.devices;
  assert.equal(records[deviceId].desiredConfig.ownerProfileId, '');
  assert.notEqual(records['other-relay'].desiredConfig?.voiceprintAutoReadonlyHandoff, true);
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
});

test('two gateways on one host sharing a session use the exact device grant and opt-in', async (t) => {
  const { owner, gateway, sessionId, command, turn } = await fixture(t);
  const second = 'stackchan-second';
  const heartbeat = (profiles) => handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId: second, kind: 'stackchan', diagnostics: { voiceprints: { ...config, profiles } },
  }) });
  assert.equal((await heartbeat([profile])).status, 200);
  assert.equal((await command(owner, { sessionId }, 'bind_session', second)).status, 202);
  for (const payload of [{ action: 'bind_owner', id: profile.id }, { action: 'set_auto_handoff', enabled: true }]) {
    assert.equal((await command(owner, payload, 'manage_voiceprints', second)).status, 202);
  }
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
  assert.equal((await turn(gateway, { deviceId: second })).entry.verifiedOwner, true);
  await heartbeat([profile, { ...profile, name: 'Duplicate', isOwnerBound: false }]);
  assert.equal((await turn(gateway, { deviceId: second })).entry.verifiedOwner, false);
});

test('a locally revoked binding stays revoked when the first heartbeat after a merge requests restore', async (t) => {
  const { owner, gateway, command, turn, store, beat } = await fixture(t);
  await command(owner, { action: 'bind_owner', id: profile.id });
  await command(owner, { action: 'set_auto_handoff', enabled: true });
  await beat();
  assert.equal((await turn(gateway)).entry.verifiedOwner, true);
  const res = await handlePostDeviceHeartbeat({ headers: gateway, json: async () => ({
    deviceId, kind: 'stackchan', needsVoiceprintRestore: true, localAudioSettings: { voiceprintOwner: true },
    diagnostics: { voiceprints: { profiles: [{ ...profile, isOwnerBound: false }], ownerProfileId: '' } },
  }) });
  assert.equal(res.jsonBody.restoreConfig.ownerProfileId, '');
  assert.equal((await store.getDeviceRegistry()).value.devices[deviceId].desiredConfig.ownerProfileId, '');
  assert.equal((await turn(gateway)).entry.verifiedOwner, false);
});

test('verification enforces strict flags, confidence floors, freshness and a bounded ledger', () => {
  const { sanitizeVoiceprintAttestation, voiceprintTurnPatch } = require('../src/lib/voiceprintAttestation');
  const now = Date.now();
  const auth = { deviceId, deviceKind: 'stackchan', member: { role: 'owner' }, desiredConfig: config };
  const check = (patch) => sanitizeVoiceprintAttestation({ ...proof(now), ...patch }, auth, now);
  assert.equal(sanitizeVoiceprintAttestation(proof(), { ...auth, member: { role: 'kid' } }), null);
  for (const delta of [-60000, 60000]) assert.equal(check(proof(now + delta)).verifiedOwner, true);
  assert.equal(check({ secondBestScore: null, margin: null }).verifiedOwner, true);
  for (const patch of [
    { autoReadonlyEnabled: false }, { boundMemberId: '' }, { profileId: '' }, { profileId: 'wrong' },
    { multiSpeaker: true }, { multiSpeaker: undefined }, { matched: false }, { matched: 1 }, { complete: false }, { stickyUsed: true },
    { reason: 'sticky_followup' }, { reason: 'partial_coverage' }, { hasEarlierAudio: true }, { segmentCount: 0 },
    { score: 0.67999 }, { score: '0.9' }, { effectiveMinScore: 0.69 }, { effectiveMinScore: NaN },
    { margin: 0.07999 }, { secondBestScore: 0.67 }, { secondBestScore: '0' }, { minMargin: 0.09 },
    { verifiedAt: 'bad' }, proof(now - 60001), proof(now + 60001),
  ]) {
    const rejected = check({ ...patch, verifiedOwner: true });
    assert.equal(rejected.verifiedOwner, false, JSON.stringify(patch));
    assert.ok(rejected.rejectionReason);
  }
  let session = { sessionId: 's_voice' };
  for (let i = 0; i < 31; i++) session = { ...session, ...voiceprintTurnPatch(session, `t_${i}`, check({})) };
  assert.equal(Object.keys(session.turnVoiceprintAttestations).length, 30);
  assert.equal(session.turnVoiceprintAttestations.t_0, undefined);
  assert.equal(session.turnVoiceprintAttestations.t_30.sourceTurnId, 't_30');
});
