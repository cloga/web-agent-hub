'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  authenticateLogin,
  authenticateMemberRequest,
  authenticateHostRequest,
  canMemberAccessSession,
  signSessionToken,
  sha256Hex,
  buildSessionCookie,
} = require('../src/lib/auth');
const { createClientAccessUrl, parseConnectionString } = require('../src/lib/webPubSub');
const {
  MemoryStore,
  AzureStorageStore,
  buildContentDisposition,
  rewriteBlobPublicUrl,
  resetStoreForTest,
  validateAttachmentBuffer,
} = require('../src/lib/store');
const { handleLogin, handleMe } = require('../src/functions/auth');
const { handleNegotiate } = require('../src/functions/pubsub');
const { RECOMMENDED_ADAPTER_VERSIONS, handleHostHeartbeat, handleListHosts } = require('../src/functions/hosts');
const {
  handleCreateSession,
  handleUpdateSession,
  handleSubmitTurn,
  handleAppendMessage,
  handleSendPeerMessage,
  handleListMessages,
} = require('../src/functions/sessions');
const { handlePresignAttachment, handleUploadAttachment, handleDownloadAttachment } = require('../src/functions/attachments');

function makeEnv() {
  return {
    HUB_SESSION_SECRET: 'test-super-secret-session-key-123456',
    HUB_MEMBERS_JSON: JSON.stringify([
      {
        memberId: 'owner',
        displayName: '爸爸',
        role: 'owner',
        passcode: `sha256:${sha256Hex('dad-pass')}`,
        allowedHosts: ['*'],
      },
      {
        memberId: 'wife',
        displayName: '妈妈',
        role: 'family',
        passcode: 'mom-pass',
        allowedHosts: ['home-pc'],
      },
      {
        memberId: 'kid',
        displayName: '宝贝',
        role: 'kid',
        passcode: 'kid-pass',
        allowedHosts: ['home-pc'],
      },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'home-pc': 'secret-home-token',
      'work-pc': 'secret-work-token',
    }),
    WEB_PUBSUB_CONNECTION_STRING:
      'Endpoint=https://example-fixture.webpubsub.azure.com;AccessKey=unit-test-access-key-0123456789abcdef;Version=1.0;',
  };
}

function makeReq({ headers = {}, body = null, params = {}, query = {} } = {}) {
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
    query,
    async json() {
      if (body === null) throw new Error('No body');
      return body;
    },
  };
}

test('host heartbeat and host list expose turn counts but ignore legacy limits on both adapters', async () => {
  const previous = { ...process.env };
  Object.assign(process.env, makeEnv());
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    for (const adapterType of ['copilot-cli', 'dsh']) {
      for (const [activeTurnsCount, drainingSessionIds, reportedBusy, busy, reportedDrain, draining = false] of [
        [0, ['draining-session'], false, true, undefined, true], [0, [], true, false],
        [4, [], false, true], [8, [], false, true], [16, [], false, true],
        [undefined, [], true, true], [undefined, ['draining-session'], false, true, undefined, true],
        [undefined, undefined, false, true, true, true], [0, undefined, false, true, true, true],
        [0, undefined, false, false], [0, [], false, false, true],
        [null, [], false, false],
      ]) {
        const heartbeat = await handleHostHeartbeat(makeReq({
          headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
          body: { adapterType, activeTurnsCount, drainingSessionIds, draining: reportedDrain,
            queuedTurnsCount: 2, maxRecommendedConcurrency: 8, busy: reportedBusy },
        }));
        assert.equal(heartbeat.status, 200);
        for (const field of ['maxRecommendedConcurrency', 'maxConcurrency', 'loadState']) {
          assert.equal(Object.hasOwn(heartbeat.jsonBody.host, field), false, field);
        }
        assert.equal(heartbeat.jsonBody.host.activeTurnsCount, activeTurnsCount ?? null);
        assert.equal(heartbeat.jsonBody.host.busy, busy);
        assert.equal(heartbeat.jsonBody.host.draining, draining);
        const listed = await handleListHosts(makeReq({ headers: { cookie: buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0] } }));
        const host = listed.jsonBody.hosts.find((item) => item.hostId === 'home-pc');
        assert.equal(host.activeTurnsCount, activeTurnsCount ?? null);
        assert.equal(host.queuedTurnsCount, 2);
        for (const field of ['maxRecommendedConcurrency', 'maxConcurrency', 'loadState']) {
          assert.equal(Object.hasOwn(host, field), false, field);
        }
        assert.equal(host.busy, busy);
        assert.equal(host.draining, draining);
      }
    }
  } finally {
    process.env = previous;
    resetStoreForTest(null);
  }
});

test('API: non-room timeout receipt round-trips progress, external session and duration', async () => {
  const previous = { ...process.env };
  Object.assign(process.env, makeEnv());
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    await store.createSession({ sessionId: 'timeout-solo', hostId: 'home-pc', memberId: 'owner' });
    const response = await handleAppendMessage(makeReq({
      headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
      params: { sessionId: 'timeout-solo' },
      body: {
        role: 'system', status: 'failed', turnId: 'timeout-turn',
        content: 'LAST CHECKPOINT: pushed branch\n---\nTimeout; resume available',
        externalSessionId: 'sdk-recover', durationMs: 5400000, timedOut: true,
      },
    }));
    assert.equal(response.status, 201);
    const [message] = await store.listMessages('timeout-solo');
    assert.match(message.content, /LAST CHECKPOINT/);
    assert.equal(message.externalSessionId, 'sdk-recover');
    assert.equal(message.durationMs, 5400000);
    assert.equal(message.timedOut, true);
  } finally {
    process.env = previous;
    resetStoreForTest(null);
  }
});

test('Azure message serialization round-trips failure duration and excludes invalid durations', async () => {
  const { indexedTable } = require('./helpers/indexed-table');
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store.getSession = async () => ({ messageCount: 0 });
  store.mutateSession = async () => ({ result: 1 });
  store.messagesTable = indexedTable().table;
  await store.appendMessage('timeout', {
    messageId: 'failure', seq: 1, role: 'system', status: 'failed',
    content: 'checkpoint', externalSessionId: 'dsh-recover', durationMs: 42, timedOut: true,
  });
  const restored = await store.getMessage('timeout', 'failure');
  assert.equal(restored.durationMs, 42);
  assert.equal(restored.externalSessionId, 'dsh-recover');
  assert.equal(restored.timedOut, true);
  for (const durationMs of [-1, Infinity, NaN, 86400001, null]) {
    const entry = await store.appendMessage('timeout', { seq: 1, durationMs });
    assert.equal(Object.hasOwn(entry, 'durationMs'), false);
  }
});

test('auth: supports sha256 and plain passcodes with signed session cookie', async () => {
  const env = makeEnv();
  const owner = authenticateLogin('dad-pass', '', env);
  assert.equal(owner.memberId, 'owner');
  assert.equal(owner.role, 'owner');

  const wife = authenticateLogin('mom-pass', 'wife', env);
  assert.equal(wife.memberId, 'wife');
  assert.equal(authenticateLogin('wrong', 'wife', env), null);

  const token = signSessionToken('wife', env);
  const cookie = buildSessionCookie(token, { secure: false });
  const req = makeReq({ headers: { cookie: cookie.split(';')[0] } });
  const verified = authenticateMemberRequest(req, env);
  assert.equal(verified.memberId, 'wife');

  const hostReq = makeReq({
    headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
  });
  assert.deepEqual(authenticateHostRequest(hostReq, env), { hostId: 'home-pc' });
});

test('webPubSub: parses connection string and signs scoped HS256 JWT', () => {
  const conn =
    'Endpoint=https://example-fixture.webpubsub.azure.com;AccessKey=unit-test-access-key-0123456789abcdef;Version=1.0;';
  const parsed = parseConnectionString(conn);
  assert.equal(parsed.wsOrigin, 'wss://example-fixture.webpubsub.azure.com');

  const access = createClientAccessUrl({
    connectionString: conn,
    hub: 'agenthub',
    userId: 'member:wife',
    roles: ['webpubsub.joinLeaveGroup.member:wife', 'webpubsub.sendToGroup.host:home-pc'],
  });
  assert.ok(access.url.startsWith('wss://example-fixture.webpubsub.azure.com/client/hubs/agenthub?access_token='));
  const [, payloadB64] = access.token.split('.');
  const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  assert.equal(claims.sub, 'member:wife');
  assert.deepEqual(claims.role, [
    'webpubsub.joinLeaveGroup.member:wife',
    'webpubsub.sendToGroup.host:home-pc',
  ]);
});

test('store: validates attachment magic bytes and rejects SVG/spoofed PNG', () => {
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  assert.deepEqual(validateAttachmentBuffer(validPng, 'image/png'), { mime: 'image/png', ext: 'png' });

  assert.throws(() => validateAttachmentBuffer(Buffer.from('<svg></svg>'), 'image/svg+xml'));
  assert.throws(() => validateAttachmentBuffer(Buffer.from('not-a-png'), 'image/png'));

  // RFC 5987 Content-Disposition for Chinese filenames must stay pure ASCII for Azure Blob SAS rscd
  const cd = buildContentDisposition('附件1-1：上海证券交易所报告表.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'abc.xlsx');
  assert.match(cd, /^[\x20-\x7e]+$/);
  assert.ok(cd.startsWith('attachment; filename="'));
  assert.ok(cd.includes("filename*=UTF-8''"));
  assert.ok(cd.includes(encodeURIComponent('附件1-1：上海证券交易所报告表.xlsx')));
});

test('current bundle digest survives heartbeat persistence and drives the same-version update badge', async (t) => {
  const fs = require('node:fs');
  const read = fs.readFileSync;
  const digest = 'a'.repeat(64);
  t.mock.method(fs, 'readFileSync', (file, ...args) => typeof file === 'string' && file.endsWith('production-release.json')
    ? JSON.stringify({ sha: 'b'.repeat(40), versions: RECOMMENDED_ADAPTER_VERSIONS, adapterDigests: { dsh: digest } })
    : read(file, ...args));
  const priorEnv = { ...process.env };
  Object.assign(process.env, makeEnv(), { HUB_PUBLIC_URL: 'https://ai.cloga.cc' });
  t.after(() => { process.env = priorEnv; });
  resetStoreForTest(new MemoryStore());
  const login = await handleLogin(makeReq({ body: { passcode: 'mom-pass' } }));
  const cookie = login.headers['Set-Cookie'].split(';')[0];
  for (const [status, expected] of [
    [{ currentSha: 'c'.repeat(12), mode: 'http' }, true],
    [{ currentSha: `${digest.slice(0, 12)}${'b'.repeat(52)}` }, true],
    [{ currentSha: digest }, false],
    [{ currentSha: digest.slice(0, 12) }, false],
    [{ mode: 'git', currentSha: 'c'.repeat(12) }, false],
    [{}, false],
  ]) {
    const hb = await handleHostHeartbeat(makeReq({
      headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
      body: { adapterType: 'dsh', version: RECOMMENDED_ADAPTER_VERSIONS.dsh, updateStatus: status },
    }));
    assert.equal(hb.status, 200);
    const res = await handleListHosts(makeReq({ headers: { cookie } }));
    const host = res.jsonBody.hosts[0];
    assert.equal(host.updateStatus.currentSha, status.currentSha);
    assert.equal(host.recommendedSha, digest.slice(0, 12));
    assert.equal(host.updateAvailable, expected);
  }
});

test('end-to-end API flow: login, host heartbeat, session isolation, turn, and attachment', async () => {
  const env = makeEnv();
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  resetStoreForTest(new MemoryStore());

  try {
    // 1. Host sends heartbeat with machine, startedAt, and outdated version
    const startedAt = '2026-12-09T01:23:45.000Z';
    const hbRes = await handleHostHeartbeat(
      makeReq({
        headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
        body: {
          displayName: '家里主力电脑',
          adapterType: 'dsh',
          version: '0.1.0',
          models: ['gpt-5.4'],
          machine: 'DESKTOP-HOME',
          startedAt,
        },
      }),
    );
    assert.equal(hbRes.status, 200);
    assert.equal(hbRes.jsonBody.host.machine, 'DESKTOP-HOME');
    assert.equal(hbRes.jsonBody.host.startedAt, startedAt);

    // 2. Wife logs in
    const loginRes = await handleLogin(makeReq({ body: { passcode: 'mom-pass' } }));
    assert.equal(loginRes.status, 200);
    const wifeCookie = loginRes.headers['Set-Cookie'].split(';')[0];

    const meRes = await handleMe(makeReq({ headers: { cookie: wifeCookie } }));
    assert.equal(meRes.jsonBody.authenticated, true);
    assert.equal(meRes.jsonBody.member.memberId, 'wife');

    // 3. Wife sees home-pc online with machine, startedAt, and updateAvailable=true
    const hostsRes = await handleListHosts(makeReq({ headers: { cookie: wifeCookie } }));
    assert.equal(hostsRes.jsonBody.hosts.length, 1);
    assert.equal(hostsRes.jsonBody.hosts[0].online, true);
    assert.equal(hostsRes.jsonBody.hosts[0].machine, 'DESKTOP-HOME');
    assert.equal(hostsRes.jsonBody.hosts[0].startedAt, startedAt);
    assert.equal(hostsRes.jsonBody.hosts[0].recommendedVersion, RECOMMENDED_ADAPTER_VERSIONS.dsh);
    assert.equal(hostsRes.jsonBody.hosts[0].updateAvailable, true);

    // Up-to-date host clears updateAvailable; invalid startedAt is sanitized to null
    const badHbRes = await handleHostHeartbeat(
      makeReq({
        headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
        body: { displayName: '家里主力电脑', adapterType: 'dsh', version: RECOMMENDED_ADAPTER_VERSIONS.dsh, models: ['gpt-5.4'], startedAt: 'not-a-date' },
      }),
    );
    assert.equal(badHbRes.status, 200);
    assert.equal(badHbRes.jsonBody.host.machine, '');
    assert.equal(badHbRes.jsonBody.host.startedAt, null);
    const updatedHostsRes = await handleListHosts(makeReq({ headers: { cookie: wifeCookie } }));
    assert.equal(updatedHostsRes.jsonBody.hosts[0].updateAvailable, false);

    // 4. Wife cannot create session on disallowed work-pc
    const forbiddenSess = await handleCreateSession(
      makeReq({ headers: { cookie: wifeCookie }, body: { hostId: 'work-pc' } }),
    );
    assert.equal(forbiddenSess.status, 403);

    // 5. Wife creates session on home-pc
    const sessRes = await handleCreateSession(
      makeReq({ headers: { cookie: wifeCookie }, body: { hostId: 'home-pc', title: '帮娃检查作业' } }),
    );
    assert.equal(sessRes.status, 201);
    const sessionId = sessRes.jsonBody.session.sessionId;

    // 6. Negotiate Web PubSub for wife
    const negRes = await handleNegotiate(
      makeReq({ headers: { cookie: wifeCookie }, body: { sessionId } }),
    );
    assert.equal(negRes.status, 200);
    assert.equal(negRes.jsonBody.mode, 'webpubsub');
    assert.equal(negRes.jsonBody.protocol, 'json.webpubsub.azure.v1');

    // 7. Kid logs in and can share wife's home-pc session (host-scoped sharing)
    const kidLogin = await handleLogin(makeReq({ body: { passcode: 'kid-pass' } }));
    const kidCookie = kidLogin.headers['Set-Cookie'].split(';')[0];
    const kidPeek = await handleListMessages(
      makeReq({ headers: { cookie: kidCookie }, params: { sessionId } }),
    );
    assert.equal(kidPeek.status, 200);

    // 8. Wife uploads PNG homework photo; family members on shared sessions can download it
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const uploadRes = await handleUploadAttachment(
      makeReq({
        headers: { cookie: wifeCookie },
        body: { filename: 'math.png', mime: 'image/png', dataBase64: validPng.toString('base64') },
      }),
    );
    assert.equal(uploadRes.status, 201);
    const attId = uploadRes.jsonBody.attachmentId;

    const kidDownload = await handleDownloadAttachment(
      makeReq({ headers: { cookie: kidCookie }, params: { memberId: 'wife', attachmentId: attId } }),
    );
    assert.equal(kidDownload.status, 200);

    const wifeDownload = await handleDownloadAttachment(
      makeReq({ headers: { cookie: wifeCookie }, params: { memberId: 'wife', attachmentId: attId } }),
    );
    assert.equal(wifeDownload.status, 200);
    assert.equal(wifeDownload.headers['X-Content-Type-Options'], 'nosniff');

    // 9. Wife submits turn and host persists assistant reply
    // Disable live network fetch in unit test by temporarily removing WEB_PUBSUB_CONNECTION_STRING
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    const turnRes = await handleSubmitTurn(
      makeReq({
        headers: { cookie: wifeCookie },
        params: { sessionId },
        body: { prompt: '请帮我看看这道数学题', attachments: [uploadRes.jsonBody] },
      }),
    );
    assert.equal(turnRes.status, 202);

    const replyRes = await handleAppendMessage(
      makeReq({
        headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
        params: { sessionId },
        body: { turnId: turnRes.jsonBody.turnId, role: 'assistant', content: '这道题可以用方程来解...', toolCallCount: 1 },
      }),
    );
    assert.equal(replyRes.status, 201);

    const listRes = await handleListMessages(
      makeReq({ headers: { cookie: wifeCookie }, params: { sessionId } }),
    );
    assert.equal(listRes.status, 200);
    assert.equal(listRes.jsonBody.messages.length, 2);
    assert.equal(listRes.jsonBody.messages[1].role, 'assistant');
    assert.equal(listRes.jsonBody.messages[1].toolCallCount, 1);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('attachments: presign supports zip/docx, relativePath sanitization, octet-stream extension fallback, and rejects spoofed zip', async () => {
  const env = makeEnv();
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  resetStoreForTest(new MemoryStore());

  try {
    const login = await handleLogin(makeReq({ body: { passcode: 'dad-pass' } }));
    const cookie = login.headers['Set-Cookie'].split(';')[0];

    // Extension fallback when browser sends application/octet-stream for .zip
    const presignZip = await handlePresignAttachment(
      makeReq({
        headers: { cookie },
        body: {
          filename: 'project.zip',
          mime: 'application/octet-stream',
          size: 4096,
          relativePath: '../escape/docs/project.zip',
        },
      }),
    );
    assert.equal(presignZip.status, 200);
    assert.equal(presignZip.jsonBody.mode, 'inline');
    assert.equal(presignZip.jsonBody.mime, 'application/zip');
    assert.equal(presignZip.jsonBody.relativePath, 'escape/docs/project.zip');

    // Valid ZIP header passes, spoofed ZIP fails
    const validZip = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00]);
    assert.deepEqual(validateAttachmentBuffer(validZip, 'application/octet-stream', 'bundle.zip'), {
      mime: 'application/zip',
      ext: 'zip',
    });
    assert.throws(() => validateAttachmentBuffer(Buffer.from('not-a-zip'), 'application/zip', 'fake.zip'));

    // Disallowed executable extension rejected
    const badPresign = await handlePresignAttachment(
      makeReq({
        headers: { cookie },
        body: { filename: 'malware.exe', mime: 'application/octet-stream', size: 1024 },
      }),
    );
    assert.equal(badPresign.status, 400);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('attachments: same-origin download uses RFC 5987 UTF-8 filename and rewriteBlobPublicUrl swaps blob origin', async () => {
  const env = makeEnv();
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  resetStoreForTest(new MemoryStore());

  try {
    // Option 1: RFC 5987 Content-Disposition for Chinese filenames (ASCII fallback + UTF-8 filename*)
    const mdDisp = buildContentDisposition('家庭周报(2026).md', 'text/markdown', 'abc.md');
    assert.match(mdDisp, /^attachment; filename="[^"]*\.md"; filename\*=UTF-8''/);
    assert.ok(mdDisp.includes(encodeURIComponent('家庭周报')));
    assert.ok(!/[^\x20-\x7E]/.test(mdDisp), 'Content-Disposition header must be ASCII-safe');

    const imgDisp = buildContentDisposition('截图.png', 'image/png', 'img.png');
    assert.match(imgDisp, /^inline; filename="[^"]*\.png"; filename\*=UTF-8''/);

    // End-to-end same-origin download without ?redirect=1 returns 200 directly
    const login = await handleLogin(makeReq({ body: { passcode: 'dad-pass' } }));
    const cookie = login.headers['Set-Cookie'].split(';')[0];
    const uploaded = await handleUploadAttachment(
      makeReq({
        headers: { cookie },
        body: {
          filename: '项目方案.md',
          mime: 'text/markdown',
          dataBase64: Buffer.from('# 方案\n内容', 'utf8').toString('base64'),
        },
      }),
    );
    assert.equal(uploaded.status, 201);

    const downloaded = await handleDownloadAttachment(
      makeReq({
        headers: { cookie },
        params: { memberId: 'owner', attachmentId: uploaded.jsonBody.attachmentId },
      }),
    );
    assert.equal(downloaded.status, 200);
    assert.match(downloaded.headers['Content-Disposition'], /^attachment; filename="[^"]*\.md"; filename\*=UTF-8''/);
    assert.ok(!/[^\x20-\x7E]/.test(downloaded.headers['Content-Disposition']));
    assert.equal(downloaded.body.toString('utf8'), '# 方案\n内容');

    // Option 2: rewriteBlobPublicUrl replaces *.blob.core.windows.net with custom HTTPS domain while preserving path & SAS
    const rawSas = 'https://example-fixture.blob.core.windows.net/web-agent-hub/attachments/wife/a1.md?sv=2026-10-06&' + 'sig=abc%3D';
    assert.equal(
      rewriteBlobPublicUrl(rawSas, 'https://files.example.test/'),
      'https://files.example.test/web-agent-hub/attachments/wife/a1.md?sv=2026-10-06&' + 'sig=abc%3D',
    );
    assert.equal(rewriteBlobPublicUrl(rawSas, ''), rawSas);
    assert.equal(rewriteBlobPublicUrl(rawSas, 'http://insecure.example.com'), rawSas);

    // Host adapter ?redirect=1 must bypass HUB_BLOB_PUBLIC_BASE_URL (usePublicBaseUrl: false),
    // while browser member ?redirect=1 uses public custom domain (usePublicBaseUrl: true).
    const calls = [];
    const store = new MemoryStore();
    store.getAttachmentDownloadSas = async (mId, aId, opts = {}) => {
      calls.push({ mId, aId, usePublicBaseUrl: opts.usePublicBaseUrl });
      return {
        url: opts.usePublicBaseUrl ? rewriteBlobPublicUrl(rawSas, 'https://files.example.test') : rawSas,
      };
    };
    resetStoreForTest(store);

    const hostRedirect = await handleDownloadAttachment(
      makeReq({
        headers: { 'x-hub-host-id': 'home-pc', 'x-hub-host-token': 'secret-home-token' },
        params: { memberId: 'owner', attachmentId: 'a1.md' },
        query: { redirect: '1' },
      }),
    );
    assert.equal(hostRedirect.status, 302);
    assert.equal(hostRedirect.headers.Location, rawSas);

    const browserRedirect = await handleDownloadAttachment(
      makeReq({
        headers: { cookie },
        params: { memberId: 'owner', attachmentId: 'a1.md' },
        query: { redirect: '1' },
      }),
    );
    assert.equal(browserRedirect.status, 302);
    assert.equal(browserRedirect.headers.Location, 'https://files.example.test/web-agent-hub/attachments/wife/a1.md?sv=2026-10-06&' + 'sig=abc%3D');
    assert.deepEqual(
      calls.map((c) => c.usePublicBaseUrl),
      [false, true],
    );
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('heartbeat preserves only validated base drift and clears it on a new legacy workspace report', async (t) => {
  const prevEnv = { ...process.env };
  Object.assign(process.env, makeEnv());
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => { process.env = prevEnv; resetStoreForTest(null); });
  const heartbeat = async (body) => {
    const response = await handleHostHeartbeat(makeReq({
      headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' }, body,
    }));
    assert.equal(response.status, 200);
    return store.getHost('home-pc');
  };
  const git = { repo: 'example/project', commit: 'abc1234' };
  const ws = { workspaceId: 'ws', path: '/repo', git };
  const checkedAt = '2026-12-19T00:00:00.000Z';
  const drift = { behindBase: 22, baseBranch: 'release/stable', baseDriftCheckedAt: checkedAt };
  const host = await heartbeat({ workspaceTree: [null,
    { ...ws, git: { ...git, ...drift } },
    { ...ws, git: { ...git, behindBase: '23', baseBranch: 'untrusted\nbranch' } },
  ] });
  assert.deepEqual(host.workspaceTree.map(({ git: sample }) => sample), [
    { ...git, dirty: false, ...drift }, { ...git, dirty: false },
  ]);
  assert.equal(Object.hasOwn(host, 'workspaceBaseDriftSamples'), false);
  assert.equal((await heartbeat({})).workspaceTree[0].git.behindBase, 22);
  assert.equal((await heartbeat({ workspaceTree: [ws] })).workspaceTree[0].git.behindBase, undefined);
});

test('heartbeat: enforces Azure Table payload budget (< 28k chars) and preserves workspaceTree on keepalive', async () => {
  const env = makeEnv();
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  resetStoreForTest(new MemoryStore());

  try {
    // 1. Oversized workspaceTree (20 workspaces x 20 sessions with long titles & paths > 64 KiB raw)
    const hugeTree = Array.from({ length: 20 }, (_, wi) => ({
      workspaceId: `ws-${wi}-${'x'.repeat(40)}`,
      title: `工作区标题-${wi}-${'长'.repeat(40)}`,
      path: `C:\\Users\\alice\\projects\\${'nested\\'.repeat(20)}repo-${wi}`,
      sessions: Array.from({ length: 20 }, (_, si) => ({
        sessionId: `sess-${wi}-${si}-${'y'.repeat(50)}`,
        title: `会话标题-${wi}-${si}-${'题'.repeat(50)}`,
        updatedAt: '2026-12-09T12:00:00.000Z',
      })),
    }));
    assert.ok(JSON.stringify(hugeTree).length > 64000);

    const hbRes = await handleHostHeartbeat(
      makeReq({
        headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
        body: {
          displayName: '家里主力电脑',
          adapterType: 'dsh',
          version: '0.2.1',
          models: Array.from({ length: 40 }, (_, i) => `provider/model-${i}`),
          workspaceTree: hugeTree,
        },
      }),
    );
    assert.equal(hbRes.status, 200);
    const serializedLen = JSON.stringify(hbRes.jsonBody.host).length;
    assert.ok(serializedLen <= 28000, `expected <= 28000 chars, got ${serializedLen}`);
    assert.ok(hbRes.jsonBody.host.workspaceTree.length > 0);

    // 2. Keepalive heartbeat omitting workspaceTree preserves the previously stored tree
    const prevTreeLen = hbRes.jsonBody.host.workspaceTree.length;
    const keepaliveRes = await handleHostHeartbeat(
      makeReq({
        headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
        body: {
          displayName: '家里主力电脑',
          adapterType: 'dsh',
          version: '0.2.1',
          models: ['gpt-5.4'],
        },
      }),
    );
    assert.equal(keepaliveRes.status, 200);
    assert.equal(keepaliveRes.jsonBody.host.workspaceTree.length, prevTreeLen);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('permissions: agent allowedMembers revokes host visibility, PubSub host send role, and mixed-ACL room access', async () => {
  const env = makeEnv();
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    // Manage home-pc (in kid's default allowedHosts) and restrict it to owner + wife only
    await store.saveAgentNode({
      agentId: 'home-pc',
      displayName: '妈妈工作电脑',
      adapterType: 'dsh',
      tokenHash: `sha256:${sha256Hex('secret-home-token')}`,
      allowedMembers: ['owner', 'wife'],
    });
    await store.saveAgentNode({
      agentId: 'game-pc',
      displayName: 'Example Assistant',
      adapterType: 'dsh',
      tokenHash: `sha256:${sha256Hex('secret-game-token')}`,
      allowedMembers: ['owner', 'kid'],
    });

    const kidLogin = await handleLogin(makeReq({ body: { passcode: 'kid-pass' } }));
    const kidCookie = kidLogin.headers['Set-Cookie'].split(';')[0];

    // Kid should ONLY see game-pc, NOT home-pc
    const kidHosts = await handleListHosts(makeReq({ headers: { cookie: kidCookie } }));
    assert.equal(kidHosts.status, 200);
    assert.deepEqual(
      kidHosts.jsonBody.hosts.map((h) => h.hostId),
      ['game-pc'],
    );

    // Browser tokens are receive-only; commands must pass authenticated HTTP ACLs.
    const neg = await handleNegotiate(makeReq({ headers: { cookie: kidCookie } }));
    assert.equal(neg.status, 200);
    const jwt = new URL(neg.jsonBody.url).searchParams.get('access_token');
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    assert.ok(!payload.role.some((role) => role.startsWith('webpubsub.sendToGroup')));
    assert.ok(!payload.role.includes('webpubsub.sendToGroup.host:home-pc'));

    // Group Chat room mixing game-pc (allowed) + home-pc (forbidden) must NOT be accessible to kid
    const nodeMap = new Map((await store.listAgentNodes()).map((n) => [n.agentId, n]));
    const kidMember = authenticateMemberRequest(makeReq({ headers: { cookie: kidCookie } }));
    assert.equal(
      canMemberAccessSession(kidMember, { kind: 'room', participants: ['game-pc', 'home-pc'] }, null, nodeMap),
      false,
    );
    assert.equal(
      canMemberAccessSession(kidMember, { kind: 'room', participants: ['game-pc'] }, null, nodeMap),
      true,
    );

    // System default executionMode is autopilot and can be overridden via HUB_DEFAULT_EXECUTION_MODE
    const meDefault = await handleMe(makeReq({ headers: { cookie: kidCookie } }));
    assert.equal(meDefault.jsonBody.systemDefaults.executionMode, 'autopilot');
    process.env.HUB_DEFAULT_EXECUTION_MODE = 'hitl';
    const meOverride = await handleMe(makeReq({ headers: { cookie: kidCookie } }));
    assert.equal(meOverride.jsonBody.systemDefaults.executionMode, 'hitl');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('dispatch-to-session: resolves workspacePath strictly from synced workspaceTree, blocks spoofed/hidden/ungrouped workspaces, and appends room notice', async () => {
  const env = makeEnv();
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    await store.saveAgentNode({
      agentId: 'home-pc',
      displayName: '家里助手',
      adapterType: 'copilot-cli',
      tokenHash: `sha256:${sha256Hex('secret-home-token')}`,
      allowedMembers: ['owner', 'wife'],
      hiddenWorkspaces: { wife: ['ws-secret'] },
    });
    await store.upsertHost({
      hostId: 'home-pc',
      displayName: '家里助手',
      adapterType: 'copilot-cli',
      status: 'online',
      workspaceTree: [
        { workspaceId: 'ws-hub', title: 'web-agent-hub', path: 'C:\\Users\\alice\\web-agent-hub', sessions: [] },
        { workspaceId: 'ws-secret', title: 'private-repo', path: 'C:\\Users\\alice\\private-repo', sessions: [] },
      ],
    });

    const ownerLogin = await handleLogin(makeReq({ body: { passcode: 'dad-pass' } }));
    const ownerCookie = ownerLogin.headers['Set-Cookie'].split(';')[0];
    const wifeLogin = await handleLogin(makeReq({ body: { passcode: 'mom-pass' } }));
    const wifeCookie = wifeLogin.headers['Set-Cookie'].split(';')[0];

    // 1. Spoofed raw workspacePath without workspaceId is completely ignored
    const spoofRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { hostId: 'home-pc', title: '尝试注入路径', workspacePath: 'C:\\Windows\\System32' },
      }),
    );
    assert.equal(spoofRes.status, 201);
    assert.equal(spoofRes.jsonBody.session.workspacePath, '');

    // 2. Unknown workspaceId or __ungrouped__ for new session is rejected (400)
    const unknownWs = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { hostId: 'home-pc', workspaceId: 'ws-nonexistent' },
      }),
    );
    assert.equal(unknownWs.status, 400);

    const ungroupedNew = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { hostId: 'home-pc', workspaceId: '__ungrouped__' },
      }),
    );
    assert.equal(ungroupedNew.status, 400);

    // 3. Hidden workspace blocked for non-owner (403)
    const hiddenRes = await handleCreateSession(
      makeReq({
        headers: { cookie: wifeCookie },
        body: { hostId: 'home-pc', workspaceId: 'ws-secret' },
      }),
    );
    assert.equal(hiddenRes.status, 403);

    // 4. Valid dispatch from Group Chat resolves real path from workspaceTree and appends system notice to room
    const roomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { kind: 'room', title: '架构讨论群', participants: ['home-pc'] },
      }),
    );
    assert.equal(roomRes.status, 201);
    const roomId = roomRes.jsonBody.session.sessionId;

    const dispatchedRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          hostId: 'home-pc',
          title: '派单：落地实现',
          workspaceId: 'ws-hub',
          workspacePath: 'C:\\evil\\spoofed',
          sourceRoomSessionId: roomId,
          replyToTurnId: 'turn-origin-42',
          executionMode: 'hitl',
        },
      }),
    );
    assert.equal(dispatchedRes.status, 201);
    assert.equal(dispatchedRes.jsonBody.session.workspacePath, 'C:\\Users\\alice\\web-agent-hub');
    assert.equal(dispatchedRes.jsonBody.session.workspaceTitle, 'web-agent-hub');
    assert.equal(dispatchedRes.jsonBody.session.sourceSessionId, roomId);
    assert.equal(dispatchedRes.jsonBody.session.sourceTurnId, 'turn-origin-42');
    assert.ok(dispatchedRes.jsonBody.session.sourceSessionTitle);
    assert.ok(dispatchedRes.jsonBody.dispatchNoticeMessage);
    assert.equal(
      dispatchedRes.jsonBody.dispatchNoticeMessage.dispatchMeta.sessionId,
      dispatchedRes.jsonBody.session.sessionId,
    );

    const roomMsgs = await handleListMessages(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    assert.equal(roomMsgs.status, 200);
    assert.ok(
      roomMsgs.jsonBody.messages.some(
        (m) => m.role === 'system' && m.dispatchMeta && m.dispatchMeta.sessionId === dispatchedRes.jsonBody.session.sessionId,
      ),
    );

    // 4b. Dispatching from a 1:1 direct session with appendDispatchNotice persists sourceSessionId/sourceTurnId and appends notice
    const directSrcRes = await handleCreateSession(
      makeReq({
        method: 'POST',
        headers: { cookie: ownerCookie },
        body: { hostId: 'home-pc', title: '单聊排查', workspaceId: 'ws-hub' },
      }),
    );
    assert.equal(directSrcRes.status, 201);
    const directSrcId = directSrcRes.jsonBody.session.sessionId;
    const directDispatchRes = await handleCreateSession(
      makeReq({
        method: 'POST',
        headers: { cookie: ownerCookie },
        body: {
          hostId: 'home-pc',
          title: '单聊派发实现',
          workspaceId: 'ws-hub',
          executionMode: 'autopilot',
          sourceSessionId: directSrcId,
          sourceTurnId: 't_direct_1',
          replyToTurnId: 't_direct_1',
          appendDispatchNotice: true,
        },
      }),
    );
    assert.equal(directDispatchRes.status, 201);
    assert.equal(directDispatchRes.jsonBody.session.sourceSessionId, directSrcId);
    assert.equal(directDispatchRes.jsonBody.session.sourceTurnId, 't_direct_1');
    assert.ok(directDispatchRes.jsonBody.dispatchNoticeMessage);
    assert.equal(
      directDispatchRes.jsonBody.dispatchNoticeMessage.dispatchMeta.sessionId,
      directDispatchRes.jsonBody.session.sessionId,
    );
    const directSrcMsgs = await handleListMessages(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: directSrcId } }),
    );
    assert.equal(directSrcMsgs.status, 200);
    assert.ok(
      directSrcMsgs.jsonBody.messages.some(
        (m) => m.role === 'system' && m.dispatchMeta && m.dispatchMeta.sessionId === directDispatchRes.jsonBody.session.sessionId,
      ),
    );

    // 5. Room busy reconciliation: completed messages, terminal batch workers, and offline hosts never cause stuck busy count
    await store.upsertHost({
      hostId: 'offline-pc',
      displayName: '离线节点',
      adapterType: 'copilot-cli',
      status: 'online',
    });
    store.hosts.get('offline-pc').lastSeenAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await store.mutateSession(roomId, () => ({
      patch: {
        activeHopChain: {
          rootTurnId: 't_root',
          stopped: false,
          phase: 'workers',
          updatedAt: new Date().toISOString(),
          activeTurns: {
            t_done: 'home-pc',
            t_failed: 'home-pc',
            t_offline: 'offline-pc',
          },
          activeBatch: {
            workers: {
              'home-pc': { turnId: 't_failed', status: 'failed' },
            },
          },
        },
      },
    }));
    await store.appendMessage(roomId, {
      turnId: 't_done',
      role: 'assistant',
      senderId: 'home-pc',
      content: '已完成',
    });
    const refreshedRoom = await handleListMessages(
      makeReq({ headers: { cookie: ownerCookie }, params: { sessionId: roomId } }),
    );
    assert.equal(refreshedRoom.status, 200);
    assert.equal(refreshedRoom.jsonBody.session.busy, false);
    assert.equal(refreshedRoom.jsonBody.session.activeTurnCount, 0);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('AzureStore message payload chunking and blob overflow avoid 64 KiB Table limit', () => {
  const {
    MESSAGE_TABLE_CHUNK_CHARS,
    MESSAGE_TABLE_MAX_CHUNKS,
    packMessagePayloadForTable,
    unpackMessagePayloadFromTable,
  } = require('../src/lib/store');

  // 1. Small payload stays inline in payloadJson
  const smallJson = JSON.stringify({ role: 'assistant', content: 'short reply' });
  const packedSmall = packMessagePayloadForTable(smallJson);
  assert.equal(packedSmall.mode, 'inline');
  assert.equal(unpackMessagePayloadFromTable(packedSmall.fields).json, smallJson);

  // 2. Large payload (> 28K chars, would exceed Azure Table 32,768 UTF-16 limit) splits into chunks
  const largeJson = JSON.stringify({ role: 'assistant', content: '中'.repeat(MESSAGE_TABLE_CHUNK_CHARS * 2 + 500) });
  const packedLarge = packMessagePayloadForTable(largeJson);
  assert.equal(packedLarge.mode, 'chunked');
  assert.ok(packedLarge.fields.payloadChunkCount >= 3);
  for (let i = 0; i < packedLarge.fields.payloadChunkCount; i += 1) {
    assert.ok(packedLarge.fields[`payloadChunk${i}`].length <= MESSAGE_TABLE_CHUNK_CHARS);
  }
  assert.equal(unpackMessagePayloadFromTable(packedLarge.fields).json, largeJson);

  // 3. Ultra-large payload (> 28K * 12 chars) offloads cleanly to Blob pointer
  const hugeJson = JSON.stringify({ role: 'assistant', content: 'A'.repeat(MESSAGE_TABLE_CHUNK_CHARS * MESSAGE_TABLE_MAX_CHUNKS + 100) });
  const packedHuge = packMessagePayloadForTable(hugeJson);
  assert.equal(packedHuge.mode, 'blob');
  assert.deepEqual(
    unpackMessagePayloadFromTable({ payloadBlobKey: 'messages/s1/m1.json', payloadJson: '' }),
    { mode: 'blob', blobKey: 'messages/s1/m1.json' },
  );
});

test('room sweep reclaims a disconnected task without timing out a sibling still making progress after two hours', async () => {
  const { reconcileRoomBatchTimeout } = require('../src/functions/sessions');
  const store = new MemoryStore();
  const now = Date.parse('2026-12-16T03:00:00Z');
  const started = now - 125 * 60_000;
  await store.createSession({
    sessionId: 'live-room-batch', kind: 'room', memberId: 'owner', title: 'Live room',
    participants: ['live-host', 'dead-host'],
  });
  await store.mutateSession('live-room-batch', () => ({ patch: {
    activeHopChain: {
      phase: 'all_discussion', activeTurns: { t_live: 'live-host', t_dead: 'dead-host' },
      activeBatch: {
        batchId: 'old-batch', kind: 'all_discussion',
        deadlineAt: new Date(started + 10 * 60_000).toISOString(),
        tasks: {
          t_live: { hostId: 'live-host', status: 'pending' },
          t_dead: { hostId: 'dead-host', status: 'pending' },
        },
      },
    },
  } }));
  const heartbeat = {
    hostId: 'live-host', lastSeenAt: new Date(now - 1_000).toISOString(),
    activeTurnIds: ['t_live'], turnActivity: [{ turnId: 't_live', lastActivityAt: now - 2_000 }],
  };
  store.hosts.set('live-host', heartbeat);
  store.hosts.set('dead-host', { hostId: 'dead-host', lastSeenAt: new Date(started).toISOString(), activeTurnIds: ['t_dead'] });
  const sweep = async () => reconcileRoomBatchTimeout(store, await store.getSession('live-room-batch'), { nowMs: now });
  const partial = (await sweep()).activeHopChain;
  assert.equal(partial.activeBatch.tasks.t_dead.status, 'timed_out');
  assert.deepEqual(partial.activeTurns, { t_live: 'live-host' });
  assert.equal(partial.activeBatch.tasks.t_live.status, 'pending');
  assert.notEqual(partial.phase, 'done');
  heartbeat.turnActivity[0].lastActivityAt = started;
  const finished = (await sweep()).activeHopChain;
  assert.equal(finished.activeBatch.tasks.t_live.status, 'timed_out');
  assert.equal(finished.phase, 'done');
});

test('reconcileRoomBatchTimeout self-heals stuck lead_summary rooms after timeout', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-lead-summary-timeout-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_ROOM_BATCH_TIMEOUT_MS = '60000';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const { reconcileRoomBatchTimeout } = require('../src/functions/sessions');
  const store = new MemoryStore();
  await store.upsertHost({ hostId: 'lead-1', displayName: 'Lead Bot', adapterType: 'copilot-cli' });
  await store.saveAgentNode({ agentId: 'lead-1', displayName: 'Lead Bot', adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash: 'h1' });
  resetStoreForTest(store);

  try {
    const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    const roomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { kind: 'room', title: 'UI & UX', participants: ['lead-1'], leadHostId: 'lead-1' },
      }),
    );
    const roomId = roomRes.jsonBody.session.sessionId;
    const staleIso = new Date(Date.now() - 120000).toISOString();
    // Simulate a legacy room already stuck in `lead_summary` without summaryDeadlineAt
    await store.mutateSession(roomId, () => ({
      patch: {
        activeHopChain: {
          rootTurnId: 't_root',
          leadHostId: 'lead-1',
          phase: 'lead_summary',
          stopped: false,
          updatedAt: staleIso,
          activeTurns: { t_sum: 'lead-1' },
          summaryTurnIds: { t_sum: true },
          activeBatch: {
            kind: 'all_discussion',
            summaryTriggered: true,
            summaryTurnId: 't_sum',
            tasks: { t_w1: { hostId: 'lead-1', status: 'completed' } },
          },
        },
      },
    }));

    const stuck = await store.getSession(roomId);
    const healed = await reconcileRoomBatchTimeout(store, stuck, { nowMs: Date.now() });
    assert.ok(healed, 'expected stuck lead_summary room to reconcile');
    assert.equal(healed.activeHopChain.phase, 'done');
    assert.deepEqual(healed.activeHopChain.activeTurns, {});
    assert.equal(healed.activeHopChain.activeBatch.summaryTimedOut, true);
    const msgs = await store.listMessages(roomId, 10);
    assert.ok(msgs.some((m) => m.role === 'system' && m.content.includes('汇总超时')));
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('reconcileRoomBatchTimeout fails over stalled lead_summary to another online member instead of prematurely converging', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-lead-summary-failover-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_ROOM_BATCH_TIMEOUT_MS = '60000';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const { reconcileRoomBatchTimeout } = require('../src/functions/sessions');
  const store = new MemoryStore();
  await store.upsertHost({ hostId: 'lead-1', displayName: 'Lead 1', adapterType: 'copilot-cli' });
  await store.upsertHost({ hostId: 'mem-2', displayName: 'Member 2', adapterType: 'copilot-cli' });
  await store.saveAgentNode({ agentId: 'lead-1', displayName: 'Lead 1', adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash: 'h1' });
  await store.saveAgentNode({ agentId: 'mem-2', displayName: 'Member 2', adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash: 'h2' });
  resetStoreForTest(store);

  try {
    const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    const roomRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { kind: 'room', title: 'Autonomous Lead Room', participants: ['lead-1', 'mem-2'], leadHostId: 'lead-1' },
      }),
    );
    const roomId = roomRes.jsonBody.session.sessionId;
    const staleIso = new Date(Date.now() - 120000).toISOString();
    await store.mutateSession(roomId, () => ({
      patch: {
        activeHopChain: {
          rootTurnId: 't_root',
          leadHostId: 'lead-1',
          phase: 'lead_summary',
          updatedAt: staleIso,
          member: { memberId: 'owner', role: 'owner' },
          activeTurns: { t_sum: 'lead-1' },
          summaryTurnIds: { t_sum: true },
          activeBatch: {
            summaryTriggered: true,
            summaryTurnId: 't_sum',
            tasks: { t_w1: { hostId: 'mem-2', status: 'done' } },
          },
        },
      },
    }));

    const stalled = await store.getSession(roomId);
    const failedOver = await reconcileRoomBatchTimeout(store, stalled, { nowMs: Date.now() });
    assert.ok(failedOver, 'expected stalled lead_summary room to fail over');
    assert.equal(failedOver.leadHostId, 'mem-2', 'should persist new online leadHostId');
    assert.equal(failedOver.activeHopChain.phase, 'lead_summary', 'should stay in lead_summary for autonomous agent takeover');
    assert.equal(failedOver.activeHopChain.leadHostId, 'mem-2');
    assert.ok(failedOver.activeHopChain.activeBatch.timedOutLeads.includes('lead-1'));
    const msgs = await store.listMessages(roomId, 10);
    assert.ok(msgs.some((m) => m.role === 'system' && m.content.includes('自动随机切换新群主')));
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('PATCH /api/sessions/{sessionId} renames direct sessions, marks titleCustom, and rejects empty title or unauthorized member', async () => {
  const env = makeEnv();
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    await store.saveAgentNode({
      agentId: 'home-pc',
      displayName: '家里助手',
      adapterType: 'copilot-cli',
      tokenHash: `sha256:${sha256Hex('secret-home-token')}`,
      allowedMembers: ['owner'],
    });
    await store.upsertHost({
      hostId: 'home-pc',
      displayName: '家里助手',
      adapterType: 'copilot-cli',
      status: 'online',
    });

    const ownerLogin = await handleLogin(makeReq({ body: { passcode: 'dad-pass' } }));
    const ownerCookie = ownerLogin.headers['Set-Cookie'].split(';')[0];
    const wifeLogin = await handleLogin(makeReq({ body: { passcode: 'mom-pass' } }));
    const wifeCookie = wifeLogin.headers['Set-Cookie'].split(';')[0];

    const created = await handleCreateSession(
      makeReq({ headers: { cookie: ownerCookie }, body: { hostId: 'home-pc' } }),
    );
    assert.equal(created.status, 201);
    const sessionId = created.jsonBody.session.sessionId;
    assert.equal(created.jsonBody.session.title, '新对话');

    // Empty / whitespace title is rejected for direct sessions
    const emptyRes = await handleUpdateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId },
        body: { title: '   ' },
      }),
    );
    assert.equal(emptyRes.status, 400);

    // Unauthorized member cannot rename another member's direct session
    const forbiddenRes = await handleUpdateSession(
      makeReq({
        headers: { cookie: wifeCookie },
        params: { sessionId },
        body: { title: '不应该成功' },
      }),
    );
    assert.equal(forbiddenRes.status, 403);

    // Valid rename updates title and sets titleCustom = true
    const renamed = await handleUpdateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId },
        body: { title: '  性能优化排查  ' },
      }),
    );
    assert.equal(renamed.status, 200);
    assert.equal(renamed.jsonBody.session.title, '性能优化排查');
    assert.equal(renamed.jsonBody.session.titleCustom, true);

    const fetched = await store.getSession(sessionId);
    assert.equal(fetched.title, '性能优化排查');
    assert.equal(fetched.titleCustom, true);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('store: allows html/log/yaml/code attachments with extension fallback and still blocks SVG', () => {
  assert.deepEqual(validateAttachmentBuffer(Buffer.from('<h1>Hi</h1>'), 'text/html', 'report.html'), {
    mime: 'text/html',
    ext: 'html',
  });
  assert.deepEqual(validateAttachmentBuffer(Buffer.from('line 1\n'), 'text/x-log', 'app.log'), {
    mime: 'text/plain',
    ext: 'txt',
  });
  assert.deepEqual(validateAttachmentBuffer(Buffer.from('a: 1\n'), 'application/octet-stream', 'deploy.yaml'), {
    mime: 'text/yaml',
    ext: 'yaml',
  });
  assert.deepEqual(validateAttachmentBuffer(Buffer.from('print(1)\n'), 'text/x-script.python', 'tool.py'), {
    mime: 'text/x-python',
    ext: 'py',
  });
  assert.deepEqual(validateAttachmentBuffer(Buffer.from('const x = 1;\n'), '', 'index.ts'), {
    mime: 'text/typescript',
    ext: 'ts',
  });
  assert.throws(() => validateAttachmentBuffer(Buffer.from('<svg></svg>'), 'image/svg+xml', 'icon.svg'));
});

test('peer-messages v1: default one-way without per-session switch, ACL 403, write-only isolation, 1-hop return anti-loop, repeat sends, blocklist, and offline receipt', async () => {
  const prevEnv = { ...process.env };
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    process.env.HUB_SESSION_SECRET = 'test-super-secret-session-key-123456';
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
      'copilot-pc': 'tok-copilot',
      'dsh-pc': 'tok-dsh',
      'owner-only-pc': 'tok-owner',
    });
    process.env.HUB_MEMBERS_JSON = JSON.stringify([
      {
        memberId: 'owner',
        displayName: '爸爸',
        role: 'owner',
        passcode: 'dad-pass',
        allowedHosts: ['*'],
        workspaceKey: 'owner',
      },
      {
        memberId: 'wife',
        displayName: '妈妈',
        role: 'family',
        passcode: 'mom-pass',
        allowedHosts: ['copilot-pc'],
        workspaceKey: 'wife',
      },
    ]);

    await store.upsertHost({ hostId: 'copilot-pc', displayName: 'Copilot PC', adapterType: 'copilot-cli', status: 'online' });
    await store.upsertHost({ hostId: 'dsh-pc', displayName: 'DSH PC', adapterType: 'dsh', status: 'online' });
    await store.upsertHost({ hostId: 'owner-only-pc', displayName: 'Owner PC', adapterType: 'dsh', status: 'online' });

    const ownerLogin = await handleLogin(makeReq({ body: { passcode: 'dad-pass' } }));
    const ownerCookie = ownerLogin.headers['Set-Cookie'].split(';')[0];
    const wifeLogin = await handleLogin(makeReq({ body: { passcode: 'mom-pass' } }));
    const wifeCookie = wifeLogin.headers['Set-Cookie'].split(';')[0];

    // Create Session A (Copilot, owner) and Session B (DSH, owner)
    const sARes = await handleCreateSession(makeReq({ headers: { cookie: ownerCookie }, body: { hostId: 'copilot-pc', title: 'Session A' } }));
    const sBRes = await handleCreateSession(makeReq({ headers: { cookie: ownerCookie }, body: { hostId: 'dsh-pc', title: 'Session B' } }));
    const sWifeRes = await handleCreateSession(makeReq({ headers: { cookie: wifeCookie }, body: { hostId: 'copilot-pc', title: 'Wife Session' } }));
    const sOwnerOnlyRes = await handleCreateSession(makeReq({ headers: { cookie: ownerCookie }, body: { hostId: 'owner-only-pc', title: 'Owner Secret' } }));

    const sidA = sARes.jsonBody.session.sessionId;
    const sidB = sBRes.jsonBody.session.sessionId;
    const sidWife = sWifeRes.jsonBody.session.sessionId;
    const sidOwnerOnly = sOwnerOnlyRes.jsonBody.session.sessionId;

    // 1. Host spoofing check -> 403
    const spoofRes = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'dsh-pc', 'x-hub-host-token': 'tok-dsh' },
      params: { sessionId: sidB },
      body: { fromSessionId: sidA, text: '冒充 A' },
    }));
    assert.equal(spoofRes.status, 403);

    // 2. Member ACL check (ID is address, not capability): wife cannot reach owner-only-pc -> 403
    const aclDeny = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'copilot-pc', 'x-hub-host-token': 'tok-copilot' },
      params: { sessionId: sidOwnerOnly },
      body: { fromSessionId: sidWife, text: '越权探测' },
    }));
    assert.equal(aclDeny.status, 403);

    // 3. Write-only isolation: copilot-pc cannot GET B's messages with just sidB -> 403
    const readOtherHost = await handleListMessages(makeReq({
      headers: { 'x-hub-host-id': 'copilot-pc', 'x-hub-host-token': 'tok-copilot' },
      params: { sessionId: sidB },
    }));
    assert.equal(readOtherHost.status, 403);

    // 4. Default allowed (no per-session switch needed): A -> B succeeds (queued) and logs on both timelines
    const askRes = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'copilot-pc', 'x-hub-host-token': 'tok-copilot' },
      params: { sessionId: sidB },
      body: { fromSessionId: sidA, text: '请汇报当前部署版本' },
    }));
    assert.equal(askRes.status, 200);
    assert.equal(askRes.jsonBody.ok, true);
    assert.equal(askRes.jsonBody.status, 'queued');
    const peerMsgId = askRes.jsonBody.peerMessageId;
    assert.ok(peerMsgId);

    const msgsB = await store.listMessages(sidB);
    assert.equal(msgsB.length, 1);
    assert.equal(msgsB[0].role, 'peer_agent');
    assert.equal(msgsB[0].fromSessionId, sidA);
    assert.equal(msgsB[0].fromHostId, 'copilot-pc');
    assert.equal(msgsB[0].peerDirection, 'incoming');

    // 5. Explicit 1-hop return by B (even without explicit replyToMessageId, server binds to latest incoming hop)
    const replyRes = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'dsh-pc', 'x-hub-host-token': 'tok-dsh' },
      params: { sessionId: sidA },
      body: { fromSessionId: sidB, text: '当前版本 v0.2.21，状态正常' },
    }));
    assert.equal(replyRes.status, 200);
    assert.equal(replyRes.jsonBody.ok, true);
    assert.equal(replyRes.jsonBody.status, 'delivered');
    assert.equal(replyRes.jsonBody.replyToMessageId, peerMsgId);

    const msgsA = await store.listMessages(sidA);
    assert.ok(msgsA.some((m) => m.role === 'peer_agent' && m.peerDirection === 'reply_incoming' && m.fromSessionId === sidB));

    // 6. Anti-loop: B cannot send a 2nd return message to A (with or without replyToMessageId); A cannot reply to B's return hop
    const doubleReply = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'dsh-pc', 'x-hub-host-token': 'tok-dsh' },
      params: { sessionId: sidA },
      body: { fromSessionId: sidB, text: '二次回传' },
    }));
    assert.equal(doubleReply.status, 200);
    assert.equal(doubleReply.jsonBody.status, 'rejected');
    assert.equal(doubleReply.jsonBody.reason, 'already_replied');

    const loopReply = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'copilot-pc', 'x-hub-host-token': 'tok-copilot' },
      params: { sessionId: sidB },
      body: { fromSessionId: sidA, text: '再回回去', replyToMessageId: replyRes.jsonBody.peerMessageId },
    }));
    assert.equal(loopReply.status, 200);
    assert.equal(loopReply.jsonBody.status, 'rejected');
    assert.equal(loopReply.jsonBody.reason, 'loop_prevented');

    // 7. One-way does NOT mean once-in-a-lifetime: A can initiate another fresh one-way delivery to B
    const secondAskRes = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'copilot-pc', 'x-hub-host-token': 'tok-copilot' },
      params: { sessionId: sidB },
      body: { fromSessionId: sidA, text: '再同步一条补充信息' },
    }));
    assert.equal(secondAskRes.status, 200);
    assert.equal(secondAskRes.jsonBody.ok, true);
    assert.equal(secondAskRes.jsonBody.status, 'queued');

    // 8. Blocklist: B blocks A -> rejected
    await handleUpdateSession(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: sidB },
      body: { blockedPeerSessionIds: [sidA] },
    }));
    const blockedRes = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'copilot-pc', 'x-hub-host-token': 'tok-copilot' },
      params: { sessionId: sidB },
      body: { fromSessionId: sidA, text: '被拉黑后再发' },
    }));
    assert.equal(blockedRes.status, 200);
    assert.equal(blockedRes.jsonBody.status, 'rejected');
    assert.equal(blockedRes.jsonBody.reason, 'blocked');

    // 9. Offline target host -> status: 'offline', and missing session -> 404 not_found
    await handleUpdateSession(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: sidB },
      body: { blockedPeerSessionIds: [] },
    }));
    store.hosts.get('dsh-pc').lastSeenAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const offlineRes = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'copilot-pc', 'x-hub-host-token': 'tok-copilot' },
      params: { sessionId: sidB },
      body: { fromSessionId: sidA, text: '离线测试' },
    }));
    assert.equal(offlineRes.status, 200);
    assert.equal(offlineRes.jsonBody.status, 'offline');

    const notFoundRes = await handleSendPeerMessage(makeReq({
      headers: { 'x-hub-host-id': 'copilot-pc', 'x-hub-host-token': 'tok-copilot' },
      params: { sessionId: 's_does_not_exist' },
      body: { fromSessionId: sidA, text: '不存在测试' },
    }));
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.jsonBody.status, 'not_found');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('reliable turn outbox: handleSubmitTurn persists pendingTurns, heartbeat reports count, host lists/acks, and stop clears unacked turns', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-pending-turn-outbox-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const { handleListPendingTurns, handleAckPendingTurn } = require('../src/functions/hosts');
  const { handleStopSession } = require('../src/functions/sessions');
  const { sha256Hex } = require('../src/lib/auth');

  const store = new MemoryStore();
  await store.saveAgentNode({
    agentId: 'example-copilot',
    displayName: 'Home Copilot',
    adapterType: 'copilot-cli',
    allowedMembers: ['owner'],
    tokenHash: `sha256:${sha256Hex('tok-example-copilot')}`,
  });
  await store.saveAgentNode({
    agentId: 'other-host',
    displayName: 'Other Host',
    adapterType: 'dsh',
    allowedMembers: ['owner'],
    tokenHash: `sha256:${sha256Hex('tok-other-host')}`,
  });
  await store.upsertHost({ hostId: 'example-copilot', displayName: 'Home Copilot', adapterType: 'copilot-cli' });
  resetStoreForTest(store);

  try {
    const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    const sessRes = await handleCreateSession(makeReq({
      headers: { cookie: ownerCookie },
      body: { hostId: 'example-copilot', title: '防丢消息验证' },
    }));
    assert.equal(sessRes.status, 201);
    const sid = sessRes.jsonBody.session.sessionId;

    // 1. Submit turn during simulated host disconnect -> persisted in pendingTurns outbox
    const submitRes = await handleSubmitTurn(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: sid },
      body: { prompt: '继续处理示例任务' },
    }));
    assert.equal(submitRes.status, 202);
    const turnId1 = submitRes.jsonBody.turnId;
    assert.ok(turnId1);

    // 2. Heartbeat reports pendingTurnCount === 1
    const hbRes = await handleHostHeartbeat(makeReq({
      headers: { 'x-hub-host-id': 'example-copilot', authorization: 'Bearer tok-example-copilot' },
      body: { displayName: 'Home Copilot', adapterType: 'copilot-cli', version: RECOMMENDED_ADAPTER_VERSIONS['copilot-cli'] },
    }));
    assert.equal(hbRes.status, 200);
    assert.equal(hbRes.jsonBody.pendingTurnCount, 1);

    // 3. Another host cannot see example-copilot's pending turns
    const otherListRes = await handleListPendingTurns(makeReq({
      headers: { 'x-hub-host-id': 'other-host', authorization: 'Bearer tok-other-host' },
    }));
    assert.equal(otherListRes.status, 200);
    assert.equal(otherListRes.jsonBody.pendingTurns.length, 0);

    // 4. Target host lists pending turns and gets full turn.start envelope
    const listRes = await handleListPendingTurns(makeReq({
      headers: { 'x-hub-host-id': 'example-copilot', authorization: 'Bearer tok-example-copilot' },
    }));
    assert.equal(listRes.status, 200);
    assert.equal(listRes.jsonBody.pendingTurns.length, 1);
    assert.equal(listRes.jsonBody.pendingTurns[0].turnId, turnId1);
    assert.equal(listRes.jsonBody.pendingTurns[0].envelope.type, 'turn.start');
    assert.equal(listRes.jsonBody.pendingTurns[0].envelope.payload.prompt, '继续处理示例任务');

    // 5. ACK removes it cleanly
    const ackRes = await handleAckPendingTurn(makeReq({
      headers: { 'x-hub-host-id': 'example-copilot', authorization: 'Bearer tok-example-copilot' },
      params: { turnId: turnId1 },
    }));
    assert.equal(ackRes.status, 200);
    assert.equal(ackRes.jsonBody.acked, true);
    const afterAck = await store.listPendingTurns('example-copilot');
    assert.equal(afterAck.length, 0);

    // 6. Stop session clears any unacked pending turns for that session
    const submitRes2 = await handleSubmitTurn(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: sid },
      body: { prompt: '取消前的消息' },
    }));
    assert.equal(submitRes2.status, 202);
    assert.equal((await store.listPendingTurns('example-copilot')).length, 1);

    const stopRes = await handleStopSession(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: sid },
      body: {},
    }));
    assert.equal(stopRes.status, 200);
    assert.equal((await store.listPendingTurns('example-copilot')).length, 0);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('in-session reply quote: single chat, Super Master, and room persist replyToMeta and inject context without cross-session leak', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-reply-quote-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;

  const { sha256Hex } = require('../src/lib/auth');
  const store = new MemoryStore();
  await store.saveAgentNode({
    agentId: 'host-alpha',
    displayName: 'Alpha Agent',
    adapterType: 'copilot-cli',
    allowedMembers: ['owner'],
    tokenHash: `sha256:${sha256Hex('tok-alpha')}`,
  });
  await store.upsertHost({
    hostId: 'host-alpha',
    displayName: 'Alpha Agent',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date().toISOString(),
  });
  resetStoreForTest(store);

  try {
    const ownerCookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];

    // 1. Single chat reply quote
    const singleSessRes = await handleCreateSession(makeReq({
      headers: { cookie: ownerCookie },
      body: { hostId: 'host-alpha', title: '单聊引用测试' },
    }));
    assert.equal(singleSessRes.status, 201);
    const singleSid = singleSessRes.jsonBody.session.sessionId;
    const origAssistantMsg = await store.appendMessage(singleSid, {
      role: 'assistant',
      senderName: 'Alpha Agent',
      content: '方案 A 采用幂等队列，方案 B 采用乐观锁重试。',
    });

    const singleTurnRes = await handleSubmitTurn(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: singleSid },
      body: {
        prompt: '请展开讲讲方案 A 的边界条件',
        replyToMessageId: origAssistantMsg.messageId,
      },
    }));
    assert.equal(singleTurnRes.status, 202);
    const savedSingleMsg = singleTurnRes.jsonBody.message;
    assert.equal(savedSingleMsg.content, '请展开讲讲方案 A 的边界条件');
    assert.equal(savedSingleMsg.replyToMessageId, origAssistantMsg.messageId);
    assert.deepEqual(savedSingleMsg.replyToMeta, {
      messageId: origAssistantMsg.messageId,
      role: 'assistant',
      senderName: 'Alpha Agent',
      snippet: '方案 A 采用幂等队列，方案 B 采用乐观锁重试。',
    });

    const pendingAfterSingle = await store.listPendingTurns('host-alpha');
    const singleTurnEnv = pendingAfterSingle.find((t) => t.turnId === singleTurnRes.jsonBody.turnId).envelope;
    assert.equal(singleTurnEnv.type, 'turn.start');
    assert.match(singleTurnEnv.payload.prompt, new RegExp(`messageId=${origAssistantMsg.messageId}`));
    assert.match(singleTurnEnv.payload.prompt, /方案 A 采用幂等队列/);
    assert.match(singleTurnEnv.payload.prompt, /\[用户当前回复\]\n请展开讲讲方案 A 的边界条件/);

    // 2. Super Master reply quote
    const smSession = await store.createSession({
      sessionId: 's_super_master_quote_test',
      hostId: 'host-alpha',
      title: 'Super Master',
      memberId: 'owner',
      isSuperMaster: true,
    });
    const smOrigMsg = await store.appendMessage(smSession.sessionId, {
      role: 'user',
      senderName: 'Example-owner',
      content: '上周确认过发布窗口定在周四晚 8 点。',
    });
    const smTurnRes = await handleSubmitTurn(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: smSession.sessionId },
      body: {
        prompt: '改成周五晚 9 点同步给所有节点',
        replyToMessageId: smOrigMsg.messageId,
      },
    }));
    assert.equal(smTurnRes.status, 202);
    assert.equal(smTurnRes.jsonBody.message.content, '改成周五晚 9 点同步给所有节点');
    assert.equal(smTurnRes.jsonBody.message.replyToMessageId, smOrigMsg.messageId);
    assert.equal(smTurnRes.jsonBody.message.replyToMeta.senderName, 'Example-owner');
    const pendingAfterSm = await store.listPendingTurns('host-alpha');
    const smTurnEnv = pendingAfterSm.find((t) => t.turnId === smTurnRes.jsonBody.turnId).envelope;
    assert.match(smTurnEnv.payload.prompt, /上周确认过发布窗口定在周四晚 8 点/);
    assert.match(smTurnEnv.payload.prompt, /\[用户当前回复\]\n改成周五晚 9 点同步给所有节点/);

    // 3. Group chat (room) reply quote
    const roomSession = await store.createSession({
      sessionId: 's_room_quote_test',
      kind: 'room',
      hostId: 'host-alpha',
      title: '项目协作群',
      memberId: 'owner',
      participants: ['host-alpha'],
      leadHostId: 'host-alpha',
    });
    const roomOrigMsg = await store.appendMessage(roomSession.sessionId, {
      role: 'assistant',
      senderId: 'host-alpha',
      senderName: 'Alpha Agent',
      content: '群聊历史结论：先做内存缓存再加 Redis。',
    });
    const roomTurnRes = await handleSubmitTurn(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: roomSession.sessionId },
      body: {
        prompt: '这个结论需要补充缓存失效策略',
        replyToMessageId: roomOrigMsg.messageId,
      },
    }));
    assert.equal(roomTurnRes.status, 202);
    assert.equal(roomTurnRes.jsonBody.message.content, '这个结论需要补充缓存失效策略');
    assert.equal(roomTurnRes.jsonBody.message.replyToMessageId, roomOrigMsg.messageId);
    assert.equal(roomTurnRes.jsonBody.message.replyToMeta.snippet, '群聊历史结论：先做内存缓存再加 Redis。');
    const pendingAfterRoom = await store.listPendingTurns('host-alpha');
    const roomTurnEnv = pendingAfterRoom.find((t) => t.turnId === roomTurnRes.jsonBody.turnId).envelope;
    assert.match(roomTurnEnv.payload.prompt, /群聊历史结论：先做内存缓存再加 Redis/);
    assert.match(roomTurnEnv.payload.prompt, /\[用户当前回复\]\n这个结论需要补充缓存失效策略/);

    // 4. Cross-session & non-existent replyToMessageId must be ignored (no leak!)
    const otherSessRes = await handleCreateSession(makeReq({
      headers: { cookie: ownerCookie },
      body: { hostId: 'host-alpha', title: '私密会话' },
    }));
    const otherSid = otherSessRes.jsonBody.session.sessionId;
    const secretMsg = await store.appendMessage(otherSid, {
      role: 'assistant',
      senderName: 'Alpha Agent',
      content: 'TOP_SECRET_OTHER_SESSION_TEXT',
    });

    const crossTurnRes = await handleSubmitTurn(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: singleSid },
      body: {
        prompt: '尝试跨会话引用',
        replyToMessageId: secretMsg.messageId,
      },
    }));
    assert.equal(crossTurnRes.status, 202);
    assert.equal(crossTurnRes.jsonBody.message.replyToMessageId, undefined);
    assert.equal(crossTurnRes.jsonBody.message.replyToMeta, undefined);
    const pendingAfterCross = await store.listPendingTurns('host-alpha');
    const crossTurnEnv = pendingAfterCross.find((t) => t.turnId === crossTurnRes.jsonBody.turnId).envelope;
    assert.equal(crossTurnEnv.payload.prompt, '尝试跨会话引用');
    assert.doesNotMatch(crossTurnEnv.payload.prompt, /TOP_SECRET_OTHER_SESSION_TEXT/);

    const missingTurnRes = await handleSubmitTurn(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId: singleSid },
      body: {
        prompt: '引用不存在的消息',
        replyToMessageId: 'm_does_not_exist_12345',
      },
    }));
    assert.equal(missingTurnRes.status, 202);
    assert.equal(missingTurnRes.jsonBody.message.replyToMessageId, undefined);
    assert.equal(missingTurnRes.jsonBody.message.replyToMeta, undefined);
    const pendingAfterMissing = await store.listPendingTurns('host-alpha');
    const missingTurnEnv = pendingAfterMissing.find((t) => t.turnId === missingTurnRes.jsonBody.turnId).envelope;
    assert.equal(missingTurnEnv.payload.prompt, '引用不存在的消息');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('direct tool-only completions preserve count and available steps; member listMessages hides hidden system rows', async () => {
  const env = makeEnv();
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    const ownerLogin = await handleLogin(makeReq({ body: { passcode: 'dad-pass' } }));
    const ownerCookie = ownerLogin.headers['Set-Cookie'].split(';')[0];
    const createRes = await handleCreateSession(makeReq({
      headers: { cookie: ownerCookie },
      body: { hostId: 'home-pc', title: 'Silent Trace Test' },
    }));
    assert.equal(createRes.status, 201);
    const sessionId = createRes.jsonBody.session.sessionId;

    // Append a hidden system message (e.g., silent follow-up wake)
    const hiddenMsg = await store.appendMessage(sessionId, {
      role: 'system',
      content: '重点工单跟进唤醒（静默）',
      hidden: true,
    });
    assert.equal(hiddenMsg.hidden, true);

    const toolEvents = [{ ordinal: 7, revision: 12, label: 'read', status: 'success', at: 1000, durationMs: 42 }];
    const silentReply = await handleAppendMessage(makeReq({
      headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
      params: { sessionId },
      body: { turnId: 't_silent_1', role: 'assistant', content: '   ', attachments: [], toolCallCount: 7, toolEvents },
    }));
    assert.equal(silentReply.status, 201);
    assert.equal(silentReply.jsonBody.message.toolCallCount, 7);

    // Persist a visible assistant message with toolCallCount > 0
    const visibleReply = await handleAppendMessage(makeReq({
      headers: { authorization: 'Bearer secret-home-token', 'x-hub-host-id': 'home-pc' },
      params: { sessionId },
      body: { turnId: 't_visible_1', role: 'assistant', content: '已核查完成。', toolCallCount: 3 },
    }));
    assert.equal(visibleReply.status, 201);
    assert.equal(visibleReply.jsonBody.message.toolCallCount, 3);

    // Member timeline must hide hidden:true system messages while keeping visible replies
    const memberList = await handleListMessages(makeReq({
      headers: { cookie: ownerCookie },
      params: { sessionId },
    }));
    assert.equal(memberList.status, 200);
    assert.equal(memberList.jsonBody.messages.some((m) => m.messageId === hiddenMsg.messageId), false);
    const persistedSilent = memberList.jsonBody.messages.find((m) => m.turnId === 't_silent_1');
    assert.equal(persistedSilent.toolCallCount, 7);
    assert.deepEqual(persistedSilent.toolEvents, toolEvents);
    const persistedVisible = memberList.jsonBody.messages.find((m) => m.turnId === 't_visible_1');
    assert.equal(persistedVisible.toolCallCount, 3);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

