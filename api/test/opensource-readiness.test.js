'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { loadMembers, signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { getPresetToolkits } = require('../src/lib/groupChat');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { handleHealth } = require('../src/functions/health');
const {
  getOnboardingDocUrl,
  getHubRepoSlug,
  handleAdminCreateHostPairingCode,
  handleHostPair,
  handleHostHeartbeat,
} = require('../src/functions/hosts');

function makeReq({ headers = {}, body = null, params = {}, url = 'https://hub.example.com/api/test' } = {}) {
  const map = new Map();
  for (const [k, v] of Object.entries(headers)) {
    map.set(k.toLowerCase(), String(v));
  }
  return {
    url,
    params,
    headers: {
      get: (name) => map.get(String(name).toLowerCase()) || null,
    },
    async json() {
      if (body === null) throw new Error('no body');
      return body;
    },
  };
}

function makeGitHubPrincipalHeader(login) {
  return Buffer.from(JSON.stringify({
    identityProvider: 'github',
    userId: `gh-${login}`,
    userDetails: login,
    userRoles: ['anonymous', 'authenticated'],
  }), 'utf8').toString('base64');
}

test('de-personalized member defaults: generic displayNames, owner-only preset, and env overrides', () => {
  const ownerOnly = loadMembers({
    HUB_OWNER_GITHUB_LOGIN: 'alice',
    HUB_MEMBER_PRESET: 'owner',
  });
  assert.equal(ownerOnly.length, 1);
  assert.equal(ownerOnly[0].memberId, 'owner');
  assert.equal(ownerOnly[0].displayName, 'Owner');
  assert.equal(ownerOnly[0].role, 'owner');

  const legacyCompat = loadMembers({
    HUB_OWNER_GITHUB_LOGIN: 'alice',
  });
  assert.deepEqual(legacyCompat.map((m) => m.memberId), ['owner', 'wife', 'kid']);
  for (const m of legacyCompat) {
    assert.doesNotMatch(m.displayName, /爸爸|妈妈|宝贝/);
  }

  const customOwnerName = loadMembers({
    HUB_OWNER_GITHUB_LOGIN: 'alice',
    HUB_OWNER_DISPLAY_NAME: 'Alice Admin',
    HUB_MEMBER_PRESET: 'owner',
  });
  assert.equal(customOwnerName[0].displayName, 'Alice Admin');

  const customToolkits = getPresetToolkits({
    HUB_PRESET_TOOLKITS_JSON: JSON.stringify([{ id: 'org-standards', repo: 'acme/standards' }]),
  });
  assert.equal(customToolkits.length, 1);
  assert.equal(customToolkits[0].repo, 'acme/standards');
  assert.equal(getPresetToolkits({ HUB_PRESET_TOOLKITS_JSON: '[]' }).length, 0);

  assert.equal(
    getOnboardingDocUrl({ HUB_ONBOARDING_DOC_URL: 'https://example.com/setup.md' }),
    'https://example.com/setup.md',
  );
  assert.equal(
    getHubRepoSlug({ HUB_REPO_SLUG: 'acme/my-hub' }),
    'acme/my-hub',
  );
});

test('/api/health reports configuration status without leaking secrets', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_STORAGE_CONNECTION_STRING = 'DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=super-secret-key;';
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://demo.webpubsub.azure.com;AccessKey=another-secret;';
  process.env.HUB_SESSION_SECRET = 'very-secret-session-signing-key-1234';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';

  try {
    const res = await handleHealth();
    assert.equal(res.status, 200);
    assert.equal(res.jsonBody.ok, true);
    assert.equal(res.jsonBody.storageConfigured, true);
    assert.equal(res.jsonBody.pubsubConfigured, true);
    assert.equal(res.jsonBody.sessionSecretConfigured, true);
    assert.equal(res.jsonBody.auth.githubOwnerEnabled, true);
    const serialized = JSON.stringify(res.jsonBody);
    assert.ok(!serialized.includes('super-secret-key'));
    assert.ok(!serialized.includes('another-secret'));
    assert.ok(!serialized.includes('very-secret-session-signing-key'));
  } finally {
    process.env = prevEnv;
  }
});

test('one-time host pairing code: owner creates, host exchanges once, heartbeat succeeds, replay & expiry fail', async () => {
  const prevEnv = { ...process.env };
  delete process.env.HUB_MEMBERS_JSON;
  delete process.env.HUB_ALLOW_DEV_DEFAULTS;
  process.env.HUB_SESSION_SECRET = 'test-super-secret-session-key-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'static-host': 'static-secret-token' });
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    const baseHeaders = {
      host: 'hub.example.com',
      'x-forwarded-proto': 'https',
    };
    const ownerHeaders = {
      ...baseHeaders,
      'x-ms-client-principal': makeGitHubPrincipalHeader('alice'),
    };

    // Unauthenticated & non-owner cannot create pairing code
    const unauth = await handleAdminCreateHostPairingCode(makeReq({ headers: baseHeaders, body: {} }));
    assert.equal(unauth.status, 401);

    const familyCookie = buildSessionCookie(signSessionToken('wife'));
    const forbidden = await handleAdminCreateHostPairingCode(makeReq({
      headers: { ...baseHeaders, cookie: familyCookie },
      body: {},
    }));
    assert.equal(forbidden.status, 403);

    // Owner creates one-time pairing code
    const created = await handleAdminCreateHostPairingCode(makeReq({
      headers: ownerHeaders,
      body: { agentId: 'laptop-copilot', displayName: 'Alice Laptop', adapterType: 'copilot-cli', ttlSec: 300 },
    }));
    assert.equal(created.status, 201);
    assert.ok(created.jsonBody.pairingCode.startsWith('pair_'));
    assert.ok(created.jsonBody.pairCommand.includes('scripts/pair-copilot-worker.mjs'));

    // Host exchanges pairing code for real hostToken
    const paired = await handleHostPair(makeReq({
      headers: baseHeaders,
      body: { pairingCode: created.jsonBody.pairingCode },
    }));
    assert.equal(paired.status, 201);
    assert.equal(paired.jsonBody.ok, true);
    assert.equal(paired.jsonBody.hostId, 'laptop-copilot');
    assert.equal(paired.jsonBody.envPrefix, 'COPILOT_HUB');
    assert.ok(paired.jsonBody.hostToken.length >= 32);

    // Paired host token works for heartbeat
    const hb = await handleHostHeartbeat(makeReq({
      headers: {
        ...baseHeaders,
        'x-hub-host-id': paired.jsonBody.hostId,
        'x-hub-host-token': paired.jsonBody.hostToken,
      },
      body: { displayName: 'Alice Laptop', adapterType: 'copilot-cli', status: 'online' },
    }));
    assert.equal(hb.status, 200);
    assert.equal(hb.jsonBody.ok, true);

    // Static HUB_HOST_TOKENS_JSON still works alongside paired hosts
    const staticHb = await handleHostHeartbeat(makeReq({
      headers: {
        ...baseHeaders,
        'x-hub-host-id': 'static-host',
        'x-hub-host-token': 'static-secret-token',
      },
      body: { displayName: 'Static Host', adapterType: 'copilot-cli', status: 'online' },
    }));
    assert.equal(staticHb.status, 200);

    // Replay of consumed pairing code is rejected
    const replay = await handleHostPair(makeReq({
      headers: baseHeaders,
      body: { pairingCode: created.jsonBody.pairingCode },
    }));
    assert.equal(replay.status, 401);

    // Expired pairing code is rejected
    const created2 = await handleAdminCreateHostPairingCode(makeReq({
      headers: ownerHeaders,
      body: { agentId: 'expired-node', adapterType: 'copilot-cli' },
    }));
    const [recKey] = Array.from(store.hostPairings.keys()).slice(-1);
    store.hostPairings.get(recKey).expiresAt = new Date(Date.now() - 1000).toISOString();
    const expiredRes = await handleHostPair(makeReq({
      headers: baseHeaders,
      body: { pairingCode: created2.jsonBody.pairingCode },
    }));
    assert.equal(expiredRes.status, 401);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('scripts/pair-copilot-worker.mjs CLI helper pairs, writes env file, and runs smoke test', async () => {
  const modUrl = pathToFileURL(path.resolve(__dirname, '..', '..', 'scripts', 'pair-copilot-worker.mjs')).href;
  const mod = await import(modUrl);

  const parsed = mod.parseCliArgs([
    '--hub', 'https://hub.example.com/',
    '--code', 'pair_test_code_1234567890',
    '--host-id', 'my-pc',
    '--name', 'My PC',
    '--write-env',
    '--smoke-test',
  ]);
  assert.equal(parsed.hubUrl, 'https://hub.example.com');
  assert.equal(parsed.writeEnv, '.env.copilot-worker');
  assert.equal(parsed.smokeTest, true);

  assert.throws(() => mod.validatePairingOptions({ hubUrl: 'ftp://bad', code: 'x' }), /invalid --hub/i);
  assert.throws(() => mod.validatePairingOptions({ hubUrl: 'https://hub.example.com' }), /--code.*--token/i);
  assert.throws(() => mod.validatePairingOptions({ hubUrl: 'https://hub.example.com', token: 'tok' }), /--host-id/i);

  const calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', headers: init.headers || {} });
    if (url.endsWith('/api/health')) {
      return { ok: true, status: 200, async json() { return { ok: true, storageConfigured: true, pubsubConfigured: true }; } };
    }
    if (url.endsWith('/api/hosts/pair')) {
      return {
        ok: true,
        status: 201,
        async json() {
          return {
            ok: true,
            hostId: 'my-pc',
            displayName: 'My PC',
            adapterType: 'copilot-cli',
            hostToken: 'issued-host-token-xyz',
          };
        },
      };
    }
    if (url.endsWith('/api/hosts/heartbeat')) {
      assert.equal(init.headers['x-hub-host-id'], 'my-pc');
      assert.equal(init.headers['x-hub-host-token'], 'issued-host-token-xyz');
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-pair-'));
  const envOut = path.join(tmpDir, '.env.copilot-worker');
  try {
    const result = await mod.pairCopilotWorker({
      hubUrl: 'https://hub.example.com',
      code: 'pair_test_code_1234567890',
      hostId: 'my-pc',
      displayName: 'My PC',
      adapterType: 'copilot-cli',
      writeEnv: envOut,
      writeWindowsEnv: false,
      smokeTest: true,
    }, { fetchImpl: mockFetch });

    assert.equal(result.ok, true);
    assert.equal(result.hostId, 'my-pc');
    assert.equal(result.heartbeatOk, true);
    assert.equal(calls.length, 3);

    const written = fs.readFileSync(envOut, 'utf8');
    assert.match(written, /COPILOT_HUB_URL=https:\/\/hub\.example\.com/);
    assert.match(written, /COPILOT_HUB_HOST_ID=my-pc/);
    assert.match(written, /COPILOT_HUB_HOST_TOKEN=issued-host-token-xyz/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
