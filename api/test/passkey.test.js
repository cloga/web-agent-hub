'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');

// Allow running locally even when @azure/functions is not installed in api/node_modules
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {} } };
  }
  return origLoad.apply(this, arguments);
};

const {
  authenticateMemberWithMethod,
  getAuthConfig,
} = require('../src/lib/auth');
const { deriveWebAuthnContext } = require('../src/lib/webauthn');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const {
  handleAdminOverview,
  handleCreateInvite,
  handleDeletePasskey,
  handleInspectInvite,
  handleLogin,
  handleMe,
  handlePasskeyLoginOptions,
  handlePasskeyLoginVerify,
  handlePasskeyRegisterOptions,
  handlePasskeyRegisterVerify,
  handleQrLoginApprove,
  handleQrLoginInspect,
  handleQrLoginPoll,
  handleQrLoginStart,
} = require('../src/functions/auth');
const {
  handleAdminCreateAgent,
  handleAdminDeleteAgent,
  handleAdminListAgents,
  handleAdminRotateAgentToken,
  handleHostHeartbeat,
  handleListHosts,
} = require('../src/functions/hosts');
const { handleCreateSession, handleDeleteSession, handleCreateShare, handleListMessages } = require('../src/functions/sessions');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { generateMatrix } = require('../../web/qr');

// Minimal CBOR encoder for test fixtures (matches RFC 8949)
function cborHead(major, value) {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 0x100) return Buffer.from([(major << 5) | 24, value]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(value, 1);
  return b;
}

function encodeCbor(val) {
  if (typeof val === 'number') {
    if (val >= 0) return cborHead(0, val);
    return cborHead(1, -1 - val);
  }
  if (Buffer.isBuffer(val)) {
    return Buffer.concat([cborHead(2, val.length), val]);
  }
  if (typeof val === 'string') {
    const b = Buffer.from(val, 'utf8');
    return Buffer.concat([cborHead(3, b.length), b]);
  }
  if (val instanceof Map) {
    const parts = [cborHead(5, val.size)];
    for (const [k, v] of val.entries()) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error(`Unsupported test CBOR type: ${typeof val}`);
}

function makeReq({ headers = {}, body = null, params = {} } = {}) {
  return {
    headers: {
      get(name) {
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === lower) return v;
        }
        return null;
      },
    },
    params,
    async json() {
      if (body === null) throw new Error('No body');
      return body;
    },
  };
}

function makeGitHubPrincipalHeader(login, provider = 'github') {
  return Buffer.from(
    JSON.stringify({
      identityProvider: provider,
      userId: '12345',
      userDetails: login,
      userRoles: ['anonymous', 'authenticated'],
    }),
    'utf8',
  ).toString('base64');
}

function createFakeAuthenticator(rpId = 'hub.example.test') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  const credIdBuf = crypto.randomBytes(32);
  const credentialId = credIdBuf.toString('base64url');
  let signCount = 0;

  const coseKey = new Map([
    [1, 2],   // kty: EC2
    [3, -7],  // alg: ES256
    [-1, 1],  // crv: P-256
    [-2, x],
    [-3, y],
  ]);

  function makeAttestation(challenge, origin) {
    const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
    const flags = Buffer.from([0x45]); // UP | UV | AT
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount, 0);
    const aaguid = Buffer.alloc(16, 0);
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(credIdBuf.length, 0);
    const authData = Buffer.concat([rpIdHash, flags, counter, aaguid, lenBuf, credIdBuf, encodeCbor(coseKey)]);
    const attObj = encodeCbor(new Map([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]));
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }),
      'utf8',
    ).toString('base64url');
    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      response: {
        clientDataJSON,
        attestationObject: attObj.toString('base64url'),
        transports: ['internal'],
      },
    };
  }

  function makeAssertion(challenge, origin, { overrideCount = null } = {}) {
    signCount = overrideCount !== null ? overrideCount : signCount + 1;
    const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
    const flags = Buffer.from([0x05]); // UP | UV
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount, 0);
    const authData = Buffer.concat([rpIdHash, flags, counter]);
    const clientDataBuf = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
      'utf8',
    );
    const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
    const signedData = Buffer.concat([authData, clientDataHash]);
    const signature = crypto.sign('sha256', signedData, privateKey);
    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: clientDataBuf.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    };
  }

  return { credentialId, makeAttestation, makeAssertion };
}

test('webauthn context: prefers Azure SWA x-ms-original-url over internal azurewebsites host', () => {
  const ctx = deriveWebAuthnContext(
    makeReq({
      headers: {
        host: 'example-fixture.azurewebsites.net',
        'x-ms-original-url': 'https://hub.example.test/api/auth/passkey/login/options',
      },
    }),
    {},
  );
  assert.equal(ctx.rpId, 'hub.example.test');
  assert.equal(ctx.origin, 'https://hub.example.test');
});

test('github owner auth: recognizes configured GitHub login and rejects others', async () => {
  const env = {
    HUB_SESSION_SECRET: 'test-super-secret-session-key-123456',
    HUB_OWNER_GITHUB_LOGIN: 'alice',
    HUB_TRUST_SWA_PRINCIPAL: '1',
  };
  const cfg = getAuthConfig(env);
  assert.equal(cfg.githubOwnerEnabled, true);
  assert.equal(cfg.passkeyEnabled, true);
  assert.equal(cfg.passcodeEnabled, false);

  const ok = authenticateMemberWithMethod(
    makeReq({ headers: { 'x-ms-client-principal': makeGitHubPrincipalHeader('Alice') } }),
    env,
  );
  assert.equal(ok.authMethod, 'github');
  assert.equal(ok.member.role, 'owner');

  const stranger = authenticateMemberWithMethod(
    makeReq({ headers: { 'x-ms-client-principal': makeGitHubPrincipalHeader('other-user') } }),
    env,
  );
  assert.equal(stranger.member, null);

  const wrongProvider = authenticateMemberWithMethod(
    makeReq({ headers: { 'x-ms-client-principal': makeGitHubPrincipalHeader('alice', 'aad') } }),
    env,
  );
  assert.equal(wrongProvider.member, null);
});

test('passkey end-to-end: GitHub owner issues single-use QR invite, family binds ES256 passkey, logs in, and owner revokes', async () => {
  const prevEnv = { ...process.env };
  delete process.env.HUB_MEMBERS_JSON;
  delete process.env.HUB_ALLOW_DEV_DEFAULTS;
  process.env.HUB_SESSION_SECRET = 'test-super-secret-session-key-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  resetStoreForTest(new MemoryStore());

  try {
    const baseHeaders = {
      host: 'hub.example.test',
      'x-forwarded-proto': 'https',
    };
    const ownerHeaders = {
      ...baseHeaders,
      'x-ms-client-principal': makeGitHubPrincipalHeader('alice'),
    };

    // Passcode login is disabled when no passcodes are configured
    const passBlocked = await handleLogin(makeReq({ headers: baseHeaders, body: { passcode: 'any' } }));
    assert.equal(passBlocked.status, 403);

    // Owner checks /api/auth/me via SWA GitHub header
    const meOwner = await handleMe(makeReq({ headers: ownerHeaders }));
    assert.equal(meOwner.jsonBody.authenticated, true);
    assert.equal(meOwner.jsonBody.authMethod, 'github');
    assert.equal(meOwner.jsonBody.member.role, 'owner');

    // Owner creates 10-minute single-use invite for wife
    const invRes = await handleCreateInvite(
      makeReq({ headers: ownerHeaders, body: { memberId: 'wife', deviceLabel: '妈妈的 iPhone' } }),
    );
    assert.equal(invRes.status, 201);
    assert.ok(invRes.jsonBody.inviteUrl.startsWith('https://hub.example.test/?invite='));
    const inviteToken = new URL(invRes.jsonBody.inviteUrl).searchParams.get('invite');

    // Local QR generator encodes the invite URL cleanly
    const qr = generateMatrix(invRes.jsonBody.inviteUrl);
    assert.ok(qr.size >= 29 && qr.size <= 53);
    assert.equal(qr.matrix[0][0], 1); // Top-left finder corner

    // Phone inspects invite preview
    const inspectRes = await handleInspectInvite(
      makeReq({ headers: baseHeaders, params: { token: inviteToken } }),
    );
    assert.equal(inspectRes.status, 200);
    assert.equal(inspectRes.jsonBody.memberId, 'wife');

    // Phone requests Passkey registration options
    const regOptsRes = await handlePasskeyRegisterOptions(
      makeReq({ headers: baseHeaders, body: { inviteToken, deviceLabel: '妈妈的 iPhone 16' } }),
    );
    assert.equal(regOptsRes.status, 200);
    assert.equal(regOptsRes.jsonBody.rp.id, 'hub.example.test');

    // Phone creates ES256 Passkey and submits attestation
    const phone = createFakeAuthenticator('hub.example.test');
    const att = phone.makeAttestation(regOptsRes.jsonBody.challenge, 'https://hub.example.test');
    const regVerifyRes = await handlePasskeyRegisterVerify(
      makeReq({
        headers: baseHeaders,
        body: {
          challenge: regOptsRes.jsonBody.challenge,
          deviceLabel: '妈妈的 iPhone 16',
          credential: att,
        },
      }),
    );
    assert.equal(regVerifyRes.status, 200);
    assert.equal(regVerifyRes.jsonBody.authenticated, true);
    assert.equal(regVerifyRes.jsonBody.member.memberId, 'wife');
    assert.ok(regVerifyRes.headers['Set-Cookie'].includes('hub_session='));

    // Reusing the same invite link fails (strictly single-use)
    const reuseInspect = await handleInspectInvite(
      makeReq({ headers: baseHeaders, params: { token: inviteToken } }),
    );
    assert.equal(reuseInspect.status, 404);

    // Non-owner cannot create invites
    const wifeCookie = regVerifyRes.headers['Set-Cookie'].split(';')[0];
    const forbiddenInv = await handleCreateInvite(
      makeReq({ headers: { ...baseHeaders, cookie: wifeCookie }, body: { memberId: 'kid' } }),
    );
    assert.equal(forbiddenInv.status, 403);

    // Phone logs in later with Passkey (ES256 assertion)
    const loginOptsRes = await handlePasskeyLoginOptions(makeReq({ headers: baseHeaders }));
    assert.equal(loginOptsRes.status, 200);
    const assertion1 = phone.makeAssertion(loginOptsRes.jsonBody.challenge, 'https://hub.example.test');
    const loginVerifyRes = await handlePasskeyLoginVerify(
      makeReq({
        headers: baseHeaders,
        body: { challenge: loginOptsRes.jsonBody.challenge, credential: assertion1 },
      }),
    );
    assert.equal(loginVerifyRes.status, 200);
    assert.equal(loginVerifyRes.jsonBody.member.memberId, 'wife');

    // SignCount rollback is rejected
    const loginOpts2 = await handlePasskeyLoginOptions(makeReq({ headers: baseHeaders }));
    const rolledBack = phone.makeAssertion(loginOpts2.jsonBody.challenge, 'https://hub.example.test', { overrideCount: 1 });
    const rollbackRes = await handlePasskeyLoginVerify(
      makeReq({
        headers: baseHeaders,
        body: { challenge: loginOpts2.jsonBody.challenge, credential: rolledBack },
      }),
    );
    assert.equal(rollbackRes.status, 401);

    // Owner sees bound passkey in overview and revokes it
    const overview = await handleAdminOverview(makeReq({ headers: ownerHeaders }));
    assert.equal(overview.status, 200);
    assert.equal(overview.jsonBody.passkeys.length, 1);
    assert.equal(overview.jsonBody.passkeys[0].deviceLabel, '妈妈的 iPhone 16');

    const delRes = await handleDeletePasskey(
      makeReq({ headers: ownerHeaders, params: { credentialId: phone.credentialId } }),
    );
    assert.equal(delRes.status, 200);

    // Revoked Passkey can no longer log in
    const loginOpts3 = await handlePasskeyLoginOptions(makeReq({ headers: baseHeaders }));
    const assertion3 = phone.makeAssertion(loginOpts3.jsonBody.challenge, 'https://hub.example.test');
    const revokedRes = await handlePasskeyLoginVerify(
      makeReq({
        headers: baseHeaders,
        body: { challenge: loginOpts3.jsonBody.challenge, credential: assertion3 },
      }),
    );
    assert.equal(revokedRes.status, 401);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('agent node management: create, heartbeat auth, member ACL, token rotation, and delete', async () => {
  const prevEnv = { ...process.env };
  delete process.env.HUB_HOST_TOKENS_JSON;
  delete process.env.HUB_MEMBERS_JSON;
  delete process.env.HUB_ALLOW_DEV_DEFAULTS;
  process.env.HUB_SESSION_SECRET = 'test-super-secret-session-key-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  resetStoreForTest(new MemoryStore());

  try {
    const baseHeaders = {
      'x-ms-original-url': 'https://hub.example.test/api/agents/manage',
    };
    const ownerHeaders = {
      ...baseHeaders,
      'x-ms-client-principal': makeGitHubPrincipalHeader('alice'),
    };
    const wifeCookie = buildSessionCookie(signSessionToken('wife'), { secure: false }).split(';')[0];
    const kidCookie = buildSessionCookie(signSessionToken('kid'), { secure: false }).split(';')[0];

    // Non-owner cannot create agent node
    const nonOwner = await handleAdminCreateAgent(
      makeReq({ headers: { cookie: wifeCookie }, body: { displayName: '非法节点' } }),
    );
    assert.equal(nonOwner.status, 403);

    // Owner creates agent node allowed for owner + wife (not kid)
    const createRes = await handleAdminCreateAgent(
      makeReq({
        headers: ownerHeaders,
        body: {
          agentId: 'example-dsh',
          displayName: '家里 DSH 助手',
          adapterType: 'dsh',
          allowedMembers: ['owner', 'wife'],
        },
      }),
    );
    assert.equal(createRes.status, 201);
    const token1 = createRes.jsonBody.hostToken;
    assert.ok(token1.length >= 32);
    assert.ok(createRes.jsonBody.setupCommand.includes('https://hub.example.test'));
    assert.ok(createRes.jsonBody.setupCommand.includes('example-dsh'));
    assert.ok(createRes.jsonBody.agentPrompt.includes('docs/agent-onboarding.md'));
    assert.ok(createRes.jsonBody.agentPrompt.includes('example-dsh'));
    assert.match(createRes.jsonBody.agentPrompt, /Node 24 LTS.*DSH Desktop.*headless DSH web profile.*systemd --user.*EnvironmentFile/);
    assert.ok(createRes.jsonBody.setupCommand.includes('DSH_HUB_HOST_ID'));
    assert.ok(createRes.jsonBody.setupCommand.includes('DSH_HUB_HOST_TOKEN'));

    // Dynamic token authenticates heartbeat via X-Hub-Host-Token (survives Azure SWA proxy stripping Authorization)
    const hb1 = await handleHostHeartbeat(
      makeReq({
        headers: { 'x-hub-host-token': token1, 'x-hub-host-id': 'example-dsh' },
        body: {
          displayName: '家里 DSH 助手',
          adapterType: 'dsh',
          models: ['gpt-5.4'],
          workspaceTree: [
            { workspaceId: 'ws-work', title: '工作文件夹', path: 'D:\\Work', sessions: [{ sessionId: 'dsh-1', title: '晋升PPT', updatedAt: '2026-12-08T10:00:00Z' }] },
            { workspaceId: 'ws-wife', title: '妈妈目录', path: 'C:\\workspaces\\wife', sessions: [{ sessionId: 'dsh-2', title: '行程规划', updatedAt: '2026-12-08T11:00:00Z' }] },
          ],
        },
      }),
    );
    assert.equal(hb1.status, 200);

    // Default is opt-out (all workspaces visible to permitted members); admin can hide specific folders per member
    const ownerHosts = await handleListHosts(makeReq({ headers: ownerHeaders }));
    assert.equal(ownerHosts.jsonBody.hosts.find((h) => h.hostId === 'example-dsh').workspaceTree.length, 2);

    const wifeHostsAll = await handleListHosts(makeReq({ headers: { cookie: wifeCookie } }));
    assert.equal(wifeHostsAll.jsonBody.hosts.length, 1);
    assert.equal(wifeHostsAll.jsonBody.hosts[0].online, true);
    assert.equal(wifeHostsAll.jsonBody.hosts[0].workspaceTree.length, 2);

    // Admin opts out ws-work for wife -> wife now only sees ws-wife and gets 403 on ws-work
    const { handleAdminUpdateAgent } = require('../src/functions/hosts');
    const optOutRes = await handleAdminUpdateAgent(
      makeReq({
        headers: ownerHeaders,
        params: { agentId: 'example-dsh' },
        body: { hiddenWorkspaces: { wife: ['ws-work'] } },
      }),
    );
    assert.equal(optOutRes.status, 200);

    const wifeHostsFiltered = await handleListHosts(makeReq({ headers: { cookie: wifeCookie } }));
    assert.equal(wifeHostsFiltered.jsonBody.hosts[0].workspaceTree.length, 1);
    assert.equal(wifeHostsFiltered.jsonBody.hosts[0].workspaceTree[0].workspaceId, 'ws-wife');

    const wifeBlockedWs = await handleCreateSession(
      makeReq({ headers: { cookie: wifeCookie }, body: { hostId: 'example-dsh', workspaceId: 'ws-work' } }),
    );
    assert.equal(wifeBlockedWs.status, 403);

    const kidHosts = await handleListHosts(makeReq({ headers: { cookie: kidCookie } }));
    assert.equal(kidHosts.jsonBody.hosts.length, 0);

    const kidSess = await handleCreateSession(
      makeReq({ headers: { cookie: kidCookie }, body: { hostId: 'example-dsh' } }),
    );
    assert.equal(kidSess.status, 403);

    // Admin list shows agent online
    const adminList = await handleAdminListAgents(makeReq({ headers: ownerHeaders }));
    assert.equal(adminList.status, 200);
    assert.equal(adminList.jsonBody.agents.length, 1);
    assert.equal(adminList.jsonBody.agents[0].online, true);

    // Rotate token -> old token rejected, new token accepted
    const rotRes = await handleAdminRotateAgentToken(
      makeReq({ headers: ownerHeaders, params: { agentId: 'example-dsh' } }),
    );
    assert.equal(rotRes.status, 200);
    const token2 = rotRes.jsonBody.hostToken;
    assert.notEqual(token2, token1);

    const oldHb = await handleHostHeartbeat(
      makeReq({ headers: { authorization: `Bearer ${token1}`, 'x-hub-host-id': 'example-dsh' }, body: {} }),
    );
    assert.equal(oldHb.status, 401);

    const newHb = await handleHostHeartbeat(
      makeReq({ headers: { authorization: `Bearer ${token2}`, 'x-hub-host-id': 'example-dsh' }, body: {} }),
    );
    assert.equal(newHb.status, 200);

    // Delete agent -> heartbeat rejected and removed from hosts
    const delRes = await handleAdminDeleteAgent(
      makeReq({ headers: ownerHeaders, params: { agentId: 'example-dsh' } }),
    );
    assert.equal(delRes.status, 200);

    const afterDelHb = await handleHostHeartbeat(
      makeReq({ headers: { authorization: `Bearer ${token2}`, 'x-hub-host-id': 'example-dsh' }, body: {} }),
    );
    assert.equal(afterDelHb.status, 401);

    const copilot = await handleAdminCreateAgent(makeReq({
      headers: ownerHeaders,
      body: { agentId: 'example-copilot', displayName: 'Copilot fixture', adapterType: 'copilot-cli' },
    }));
    assert.equal(copilot.status, 201);
    assert.match(copilot.jsonBody.agentPrompt, /Node 24 LTS.*Windows.*install-linux-systemd\.sh.*systemd --user.*EnvironmentFile/);
    assert.match(copilot.jsonBody.agentPrompt, /COPILOT_HUB_HOST_ID: example-copilot/);

    // Shared family sessions on allowed hosts: kid and wife share home-pc sessions (read, share, delete)
    const wifeSess = await handleCreateSession(
      makeReq({ headers: { cookie: wifeCookie }, body: { hostId: 'home-pc', title: '待删除测试' } }),
    );
    assert.equal(wifeSess.status, 201);
    const sidToDel = wifeSess.jsonBody.session.sessionId;

    // Owner creates an agent node allowed for owner + wife (not kid) and shares a session on it
    const shareNode = await handleAdminCreateAgent(
      makeReq({
        headers: ownerHeaders,
        body: { agentId: 'shared-dsh', displayName: '家庭共享节点', adapterType: 'dsh', allowedMembers: ['owner', 'wife'] },
      }),
    );
    assert.equal(shareNode.status, 201);

    const ownerSess = await handleCreateSession(
      makeReq({ headers: ownerHeaders, body: { hostId: 'shared-dsh', workspaceId: 'ws-wife', title: '共享对话' } }),
    );
    assert.equal(ownerSess.status, 201);
    const sharedSid = ownerSess.jsonBody.session.sessionId;

    // Unpermitted member (kid) cannot share or open a session on shared-dsh
    const kidShare = await handleCreateShare(
      makeReq({ headers: { cookie: kidCookie }, params: { sessionId: sharedSid }, body: {} }),
    );
    assert.equal(kidShare.status, 403);

    // Owner shares the session -> returns direct ?session=<id> link
    const ownerShare = await handleCreateShare(
      makeReq({
        headers: { ...ownerHeaders, 'x-ms-original-url': 'https://hub.example.test/api/sessions/share' },
        params: { sessionId: sharedSid },
        body: {},
      }),
    );
    assert.equal(ownerShare.status, 200);
    assert.equal(ownerShare.jsonBody.shareUrl, `https://hub.example.test/?session=${sharedSid}`);

    // Unauthenticated visitor is rejected with 401
    const anonRead = await handleListMessages(
      makeReq({ headers: {}, params: { sessionId: sharedSid } }),
    );
    assert.equal(anonRead.status, 401);

    // Permitted logged-in member (wife) can open the live session directly
    const wifeAfterShare = await handleListMessages(
      makeReq({ headers: { cookie: wifeCookie }, params: { sessionId: sharedSid } }),
    );
    assert.equal(wifeAfterShare.status, 200);
    assert.equal(wifeAfterShare.jsonBody.session.sessionId, sharedSid);

    // Unpermitted logged-in member (kid, no access to shared-dsh) is still rejected with 403
    const kidAfterShare = await handleListMessages(
      makeReq({ headers: { cookie: kidCookie }, params: { sessionId: sharedSid } }),
    );
    assert.equal(kidAfterShare.status, 403);

    // Kid has access to home-pc so can delete shared session cleanly
    const kidDel = await handleDeleteSession(
      makeReq({ headers: { cookie: kidCookie }, params: { sessionId: sidToDel } }),
    );
    assert.equal(kidDel.status, 200);
    assert.equal(kidDel.jsonBody.deleted, true);

    const dupDel = await handleDeleteSession(
      makeReq({ headers: { cookie: wifeCookie }, params: { sessionId: sidToDel } }),
    );
    assert.equal(dupDel.status, 404);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('qr phone-to-desktop login: start -> inspect -> wrong secret rejected -> phone approve -> single-use desktop poll', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-qr-login-secret-key-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  resetStoreForTest(new MemoryStore());

  const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
  const baseHeaders = {
    'x-ms-original-url': 'https://hub.example.test/api/auth/qr-login/start',
    'user-agent': 'Mozilla/5.0 (Windows NT 6.1; Win64; x64) Chrome/109.0',
  };

  try {
    // 1. Old desktop starts QR login
    const startRes = await handleQrLoginStart(makeReq({ headers: baseHeaders }));
    assert.equal(startRes.status, 201);
    const { token, pollSecret, loginUrl, deviceHint } = startRes.jsonBody;
    assert.ok(token.length >= 24);
    assert.ok(pollSecret.length >= 24);
    assert.equal(loginUrl, `https://hub.example.test/?qrlogin=${encodeURIComponent(token)}`);
    assert.equal(deviceHint, 'Windows 7 · Chrome');

    // 2. Desktop polls while pending
    const pollPending = await handleQrLoginPoll(
      makeReq({ headers: baseHeaders, body: { token, pollSecret } }),
    );
    assert.equal(pollPending.status, 200);
    assert.equal(pollPending.jsonBody.status, 'pending');

    // 3. Attacker without pollSecret cannot poll
    const wrongPoll = await handleQrLoginPoll(
      makeReq({ headers: baseHeaders, body: { token, pollSecret: 'wrong-secret' } }),
    );
    assert.equal(wrongPoll.status, 403);

    // 4. Phone inspects QR login info
    const inspectRes = await handleQrLoginInspect(
      makeReq({ headers: baseHeaders, params: { token } }),
    );
    assert.equal(inspectRes.status, 200);
    assert.equal(inspectRes.jsonBody.status, 'pending');
    assert.equal(inspectRes.jsonBody.deviceHint, 'Windows 7 · Chrome');

    // 5. Unauthenticated phone cannot approve
    const anonApprove = await handleQrLoginApprove(
      makeReq({ headers: baseHeaders, body: { token, approve: true } }),
    );
    assert.equal(anonApprove.status, 401);

    // 6. Authenticated phone (wife) approves
    const wifeCookie = buildSessionCookie(signSessionToken('wife'), { secure: false }).split(';')[0];
    const approveRes = await handleQrLoginApprove(
      makeReq({ headers: { ...baseHeaders, cookie: wifeCookie }, body: { token, approve: true } }),
    );
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.jsonBody.status, 'approved');

    // 7. Desktop polls and receives session cookie for wife
    const pollDone = await handleQrLoginPoll(
      makeReq({ headers: baseHeaders, body: { token, pollSecret } }),
    );
    assert.equal(pollDone.status, 200);
    assert.equal(pollDone.jsonBody.status, 'approved');
    assert.equal(pollDone.jsonBody.member.memberId, 'wife');
    assert.ok(pollDone.headers['Set-Cookie'].includes('hub_session='));

    // 8. Replaying poll is rejected (single-use)
    const pollReplay = await handleQrLoginPoll(
      makeReq({ headers: baseHeaders, body: { token, pollSecret } }),
    );
    assert.equal(pollReplay.status, 200);
    assert.equal(pollReplay.jsonBody.status, 'expired');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});
