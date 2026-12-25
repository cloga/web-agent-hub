'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const {
  ONE_LINE_INSTALL_ADAPTERS,
  buildOneLineInstallCommands,
} = require('../src/lib/installerCommands');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');

const origLoad = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : origLoad.call(this, name, ...args);
};
const {
  handleAdminCreateHostPairingCode,
  handleAdminCreateAgent,
  handleAdminUpdateAgent,
  handleAdminRotateAgentToken,
  handleHostPair,
} = require('../src/functions/hosts');
Module._load = origLoad;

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

function setupOwnerEnv() {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'synthetic-installer-test-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  process.env.HUB_MEMBER_PRESET = 'owner';
  delete process.env.HUB_MEMBERS_JSON;
  const store = new MemoryStore();
  resetStoreForTest(store);
  const baseHeaders = { 'x-forwarded-host': 'hub.example.com', 'x-forwarded-proto': 'https' };
  const ownerHeaders = { ...baseHeaders, 'x-ms-client-principal': makeGitHubPrincipalHeader('alice') };
  return {
    store,
    baseHeaders,
    ownerHeaders,
    restore() {
      process.env = prevEnv;
      resetStoreForTest(null);
    },
  };
}

test('buildOneLineInstallCommands formats copilot-cli and dsh commands and rejects invalid inputs', () => {
  assert.deepEqual([...ONE_LINE_INSTALL_ADAPTERS].sort(), ['copilot-cli', 'dsh']);

  const code = 'pair_AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  const copilot = buildOneLineInstallCommands({
    origin: 'https://hub.example.com///',
    pairingCode: code,
    adapterType: 'copilot-cli',
  });
  assert.deepEqual(copilot, {
    linux: `curl -fsSL "https://hub.example.com/install.sh" | bash -s -- --hub "https://hub.example.com" --code "${code}"`,
    windows: `irm "https://hub.example.com/install.ps1" | iex; Install-WebAgentHub -Hub "https://hub.example.com" -Code "${code}"`,
    statusLinux: 'curl -fsSL "https://hub.example.com/install.sh" | bash -s -- --hub "https://hub.example.com" --status',
    statusWindows: 'irm "https://hub.example.com/install.ps1" | iex; Install-WebAgentHub -Hub "https://hub.example.com" -Status',
    uninstallLinux: 'curl -fsSL "https://hub.example.com/install.sh" | bash -s -- --hub "https://hub.example.com" --uninstall',
    uninstallWindows: 'irm "https://hub.example.com/install.ps1" | iex; Install-WebAgentHub -Hub "https://hub.example.com" -Uninstall',
  });

  const dsh = buildOneLineInstallCommands({
    origin: 'https://hub.example.com/',
    pairingCode: code,
    adapterType: 'dsh',
  });
  assert.equal(
    dsh.linux,
    `curl -fsSL "https://hub.example.com/install.sh" | bash -s -- --hub "https://hub.example.com" --adapter dsh --code "${code}"`,
  );
  assert.equal(
    dsh.windows,
    `irm "https://hub.example.com/install.ps1" | iex; Install-WebAgentHub -Hub "https://hub.example.com" -Adapter dsh -Code "${code}"`,
  );

  // Unsupported adapters
  assert.equal(buildOneLineInstallCommands({ origin: 'https://hub.example.com', pairingCode: code, adapterType: 'other' }), null);
  assert.equal(buildOneLineInstallCommands({ origin: 'https://hub.example.com', pairingCode: code, adapterType: 'custom' }), null);

  // Invalid pairing codes or missing origin
  assert.equal(buildOneLineInstallCommands({ origin: 'https://hub.example.com', pairingCode: 'bad_code', adapterType: 'copilot-cli' }), null);
  assert.equal(buildOneLineInstallCommands({ origin: 'https://hub.example.com', pairingCode: 'pair_short', adapterType: 'copilot-cli' }), null);
  assert.equal(buildOneLineInstallCommands({ origin: 'https://hub.example.com', pairingCode: 'pair_has spaces_1234567890', adapterType: 'copilot-cli' }), null);
  assert.equal(buildOneLineInstallCommands({ origin: '', pairingCode: code, adapterType: 'copilot-cli' }), null);
  assert.equal(buildOneLineInstallCommands({ origin: 'https://hub.example.com', pairingCode: '', adapterType: 'copilot-cli' }), null);
});

test('POST /api/agents/pairing-codes returns installCommands with linux and windows alongside pairCommand', async () => {
  const ctx = setupOwnerEnv();
  try {
    const res = await handleAdminCreateHostPairingCode(makeReq({
      headers: ctx.ownerHeaders,
      body: { agentId: 'work-copilot', displayName: 'Work Copilot', adapterType: 'copilot-cli', ttlSec: 600 },
    }));
    assert.equal(res.status, 201);
    assert.ok(res.jsonBody.pairCommand.includes('scripts/pair-copilot-worker.mjs'));
    assert.ok(res.jsonBody.installCommands);
    assert.ok(res.jsonBody.installCommands.linux.includes(`/install.sh" | bash -s -- --hub "https://hub.example.com" --code "${res.jsonBody.pairingCode}"`));
    assert.ok(res.jsonBody.installCommands.windows.includes(`/install.ps1" | iex; Install-WebAgentHub -Hub "https://hub.example.com" -Code "${res.jsonBody.pairingCode}"`));

    const dshRes = await handleAdminCreateHostPairingCode(makeReq({
      headers: ctx.ownerHeaders,
      body: { agentId: 'work-dsh', displayName: 'Work DSH', adapterType: 'dsh' },
    }));
    assert.equal(dshRes.status, 201);
    assert.ok(dshRes.jsonBody.installCommands.linux.includes('--adapter dsh'));
    assert.ok(dshRes.jsonBody.installCommands.windows.includes('-Adapter dsh'));
  } finally {
    ctx.restore();
  }
});

test('POST /api/agents/manage and rotate-token return pairing bundle for copilot-cli/dsh, omit for other, and pair preserves metadata', async () => {
  const ctx = setupOwnerEnv();
  try {
    // 1. copilot-cli create returns pairing bundle
    const createdCopilot = await handleAdminCreateAgent(makeReq({
      headers: ctx.ownerHeaders,
      body: {
        agentId: 'node-copilot',
        displayName: 'Node Copilot',
        adapterType: 'copilot-cli',
        roles: ['builder', 'reviewer'],
        mutedDefects: ['flaky-ci'],
      },
    }));
    assert.equal(createdCopilot.status, 201);
    assert.match(createdCopilot.jsonBody.pairingCode, /^pair_[A-Za-z0-9_-]{16,128}$/);
    assert.ok(createdCopilot.jsonBody.pairingExpiresAt);
    assert.ok(createdCopilot.jsonBody.installCommands.linux.includes(createdCopilot.jsonBody.pairingCode));
    assert.ok(createdCopilot.jsonBody.installCommands.windows.includes(createdCopilot.jsonBody.pairingCode));

    // Set hiddenWorkspaces and defaultCopilotAccount before pairing
    const updated = await handleAdminUpdateAgent(makeReq({
      headers: ctx.ownerHeaders,
      params: { agentId: 'node-copilot' },
      body: {
        hiddenWorkspaces: { owner: ['secret-repo'] },
        defaultCopilotAccount: 'alice-dev',
        roles: ['builder', 'reviewer'],
        mutedDefects: ['flaky-ci'],
      },
    }));
    assert.equal(updated.status, 200);

    // Pair with create's pairingCode and verify metadata preserved
    const paired1 = await handleHostPair(makeReq({
      headers: ctx.baseHeaders,
      body: { pairingCode: createdCopilot.jsonBody.pairingCode },
    }));
    assert.equal(paired1.status, 201);
    assert.equal(paired1.jsonBody.agentId, 'node-copilot');
    assert.equal(paired1.jsonBody.envPrefix, 'COPILOT_HUB');

    const storedAfterPair1 = await ctx.store.getAgentNode('node-copilot');
    assert.deepEqual(storedAfterPair1.roles, ['builder', 'reviewer']);
    assert.deepEqual(storedAfterPair1.hiddenWorkspaces, { owner: ['secret-repo'] });
    assert.deepEqual(storedAfterPair1.mutedDefects, ['flaky-ci']);
    assert.equal(storedAfterPair1.defaultCopilotAccount, 'alice-dev');

    // 2. dsh create + rotate-token returns pairing bundle with -Adapter dsh / --adapter dsh
    const createdDsh = await handleAdminCreateAgent(makeReq({
      headers: ctx.ownerHeaders,
      body: {
        agentId: 'node-dsh',
        displayName: 'Node DSH',
        adapterType: 'dsh',
        roles: ['desktop'],
        mutedDefects: ['sleep-jitter'],
      },
    }));
    assert.equal(createdDsh.status, 201);
    assert.match(createdDsh.jsonBody.pairingCode, /^pair_[A-Za-z0-9_-]{16,128}$/);
    assert.ok(createdDsh.jsonBody.pairingExpiresAt);
    assert.ok(createdDsh.jsonBody.installCommands.linux.includes('--adapter dsh'));
    assert.ok(createdDsh.jsonBody.installCommands.windows.includes('-Adapter dsh'));

    await handleAdminUpdateAgent(makeReq({
      headers: ctx.ownerHeaders,
      params: { agentId: 'node-dsh' },
      body: { hiddenWorkspaces: { owner: ['private-ws'] }, roles: ['desktop'], mutedDefects: ['sleep-jitter'] },
    }));

    const rotated = await handleAdminRotateAgentToken(makeReq({
      headers: ctx.ownerHeaders,
      params: { agentId: 'node-dsh' },
    }));
    assert.equal(rotated.status, 200);
    assert.match(rotated.jsonBody.pairingCode, /^pair_[A-Za-z0-9_-]{16,128}$/);
    assert.notEqual(rotated.jsonBody.pairingCode, createdDsh.jsonBody.pairingCode);
    assert.ok(rotated.jsonBody.pairingExpiresAt);
    assert.ok(rotated.jsonBody.installCommands.linux.includes('--adapter dsh'));
    assert.ok(rotated.jsonBody.installCommands.windows.includes('-Adapter dsh'));

    const paired2 = await handleHostPair(makeReq({
      headers: ctx.baseHeaders,
      body: { pairingCode: rotated.jsonBody.pairingCode },
    }));
    assert.equal(paired2.status, 201);
    assert.equal(paired2.jsonBody.agentId, 'node-dsh');
    assert.equal(paired2.jsonBody.envPrefix, 'DSH_HUB');

    const storedAfterPair2 = await ctx.store.getAgentNode('node-dsh');
    assert.deepEqual(storedAfterPair2.roles, ['desktop']);
    assert.deepEqual(storedAfterPair2.hiddenWorkspaces, { owner: ['private-ws'] });
    assert.deepEqual(storedAfterPair2.mutedDefects, ['sleep-jitter']);

    // 3. other adapter omits pairingCode, pairingExpiresAt, installCommands on create and rotate
    const createdOther = await handleAdminCreateAgent(makeReq({
      headers: ctx.ownerHeaders,
      body: { agentId: 'node-other', displayName: 'Node Other', adapterType: 'other' },
    }));
    assert.equal(createdOther.status, 201);
    assert.equal(Object.hasOwn(createdOther.jsonBody, 'pairingCode'), false);
    assert.equal(Object.hasOwn(createdOther.jsonBody, 'pairingExpiresAt'), false);
    assert.equal(Object.hasOwn(createdOther.jsonBody, 'installCommands'), false);

    const rotatedOther = await handleAdminRotateAgentToken(makeReq({
      headers: ctx.ownerHeaders,
      params: { agentId: 'node-other' },
    }));
    assert.equal(rotatedOther.status, 200);
    assert.equal(Object.hasOwn(rotatedOther.jsonBody, 'pairingCode'), false);
    assert.equal(Object.hasOwn(rotatedOther.jsonBody, 'pairingExpiresAt'), false);
    assert.equal(Object.hasOwn(rotatedOther.jsonBody, 'installCommands'), false);
  } finally {
    ctx.restore();
  }
});
