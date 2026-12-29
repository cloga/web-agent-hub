'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const registeredRoutes = [];
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') {
    return {
      app: {
        http(routeName, options) {
          registeredRoutes.push({ routeName, ...options });
        },
      },
    };
  }
  return originalLoad.apply(this, arguments);
};

const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { encryptFields } = require('../src/lib/capabilityVault');
const {
  MAX_BUCKETS_PER_DAY,
  OVERFLOW_BUCKET_KEY,
  formatUtcDateKey,
  sanitizeUsageEvent,
  estimateCapabilityCostCny,
  recordCapabilityUsage,
  recordCapabilityUsageBatch,
  queryCapabilityUsage,
} = require('../src/lib/capabilityUsage');
const {
  checkCapabilityRateLimit,
  evaluateCapabilityBudget,
  resetCapabilityGovernanceForTest,
} = require('../src/lib/capabilityGovernance');
const { handleGetCapabilityUsage } = require('../src/functions/capabilityUsage');
const {
  handlePostSpeechTts,
  handlePostSpeechStt,
  handlePostSpeechToken,
} = require('../src/functions/speech');
const { synthesizeGameVaultTts } = require('../src/lib/gameTts');
const { handlePostDeviceHeartbeat } = require('../src/functions/devices');
const { indexedTable } = require('./helpers/indexed-table');

function azureFixture() {
  const { table } = indexedTable();
  const makeStore = () => Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    sessionsTable: table,
  });
  return { store: makeStore(), peer: makeStore() };
}

function makeEnv(extra = {}) {
  return {
    HUB_SESSION_SECRET: 'cap-governance-unit-test-secret-key',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'kid', role: 'kid', allowedHosts: ['host-alpha'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'host-alpha': 'alpha-host-token',
      'stackchan-gw': 'gw-host-token',
    }),
    ...extra,
  };
}

async function makeConfiguredVaultStore(env, { includeBillingBudget = null } = {}) {
  const store = new MemoryStore();
  const secret = env.HUB_VAULT_KEY || env.HUB_SESSION_SECRET;
  const keys = {
    azure_speech: {
      keyId: 'azure_speech',
      encrypted: encryptFields({ key: 'azure-test-key', region: 'eastus' }, secret),
      updatedAt: '2026-12-29T00:00:00.000Z',
      updatedBy: 'owner',
      verified: {
        ok: true,
        capabilities: { realtimeAsr: true, stt: true, tts: true },
        checks: { sts: { ok: true, status: 200 } },
      },
    },
    volcengine_speech: {
      keyId: 'volcengine_speech',
      encrypted: encryptFields({ apiKey: 'volc-test-key', realtimeModel: 'seed-asr-realtime-2.0' }, secret),
      updatedAt: '2026-12-29T00:00:00.000Z',
      updatedBy: 'owner',
      verified: {
        ok: true,
        capabilities: { realtimeAsr: true, tts: true },
        checks: { realtimeAsr: { ok: true }, tts: { ok: true } },
      },
    },
  };
  if (includeBillingBudget !== null) {
    keys.volcengine_billing = {
      keyId: 'volcengine_billing',
      encrypted: encryptFields({
        accessKeyId: 'AKLT_TEST',
        secretAccessKey: 'SECRET_TEST',
        dailyBudget: String(includeBillingBudget),
      }, secret),
      updatedAt: '2026-12-29T00:00:00.000Z',
      updatedBy: 'owner',
    };
  }
  await store.saveCapabilityVault(undefined, { keys });
  return store;
}

function makeReq({ url = 'http://localhost/api/capabilities/usage', memberId = '', hostToken = '', body = undefined, env = makeEnv() } = {}) {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  process.env.HUB_SESSION_SECRET = env.HUB_SESSION_SECRET;
  try {
    const headers = {};
    if (memberId) headers.cookie = buildSessionCookie(signSessionToken(memberId)).split(';')[0];
    if (hostToken) headers['x-hub-host-token'] = hostToken;
    return {
      url,
      headers,
      async json() { return body; },
    };
  } finally {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
  }
}

function makeSpeechFetch() {
  return async (url) => {
    const str = String(url);
    if (str.includes('tts.speech.microsoft.com')) {
      return { ok: true, status: 200, async arrayBuffer() { return Buffer.from('azure-mp3-bytes'); } };
    }
    if (str.includes('volces.com')) {
      const audio = Buffer.from('volc-mp3-bytes').toString('base64');
      return {
        ok: true,
        status: 200,
        async text() { return `${JSON.stringify({ event: 'audio', audio })}\n${JSON.stringify({ event: 'final' })}\n`; },
      };
    }
    if (str.includes('transcriptions:transcribe')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            combinedPhrases: [{ text: 'hello world' }],
            phrases: [{ speaker: 1, text: 'hello world', offsetMilliseconds: 0, durationMilliseconds: 3600, confidence: 0.95 }],
          };
        },
      };
    }
    if (str.includes('/sts/v1.0/issueToken')) {
      return { ok: true, status: 200, async text() { return 'azure-sts-token-123'; } };
    }
    throw new Error(`Unexpected URL: ${str}`);
  };
}

test('registers GET capabilities/usage route', () => {
  const routes = registeredRoutes.map((r) => `${r.methods.join(',')} ${r.route}`);
  assert.ok(routes.includes('GET capabilities/usage'));
});

for (const [name, createFixture] of [
  ['MemoryStore', () => { const s = new MemoryStore(); return { store: s, peer: s }; }],
  ['AzureStorageStore', azureFixture],
]) {
  test(`${name}: getCapabilityUsage / saveCapabilityUsage parity and CAS concurrency`, async () => {
    const { store, peer } = createFixture();
    const dateKey = '2026-12-29';

    const empty = await store.getCapabilityUsage(dateKey);
    assert.equal(empty.etag, undefined);
    assert.deepEqual(empty.value, { dateUtc: dateKey, buckets: {} });

    const saved1 = await store.saveCapabilityUsage(dateKey, undefined, { dateUtc: dateKey, buckets: { a: { calls: 1 } } });
    assert.equal(saved1, true);

    // Stale etag must fail CAS
    const stale = await peer.saveCapabilityUsage(dateKey, undefined, { dateUtc: dateKey, buckets: { b: { calls: 2 } } });
    assert.equal(stale, false);

    // Concurrent recordCapabilityUsageBatch retries CAS cleanly and preserves both writes
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const [r1, r2] = await Promise.all([
      recordCapabilityUsage(store, { capability: 'speech.tts', provider: 'volcengine', units: 100, consumer: 'member:owner' }, { now }),
      recordCapabilityUsage(peer, { capability: 'speech.tts', provider: 'azure', units: 200, consumer: 'host:host-alpha' }, { now }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    const summary = await queryCapabilityUsage(peer, { days: 1, now });
    assert.equal(summary.totals.calls, 2);
    assert.equal(summary.totals.units, 300);
    assert.equal(summary.byProvider.volcengine.units, 100);
    assert.equal(summary.byProvider.azure.units, 200);
  });
}

test('privacy redaction invariant: disallowed fields and secret payloads never enter stored JSON', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-29T09:00:00.000Z');
  const secrets = [
    'TOP_SECRET_USER_TEXT_987',
    'PRIVATE_PROMPT_CONTENT_654',
    'SENSITIVE_TRANSCRIPT_321',
    'U0VDUkVUX0FVRElPX0JBU0U2NA==',
    'sk-live-super-secret-apikey-111',
    'eyJhbGciOiJIUzI1NiJ9.secret-jwt',
    'my-ultra-secret-value',
    'hunter2-password-999',
    'Bearer super-secret-auth-header',
    'hub_session=secret-cookie-val',
  ];

  const event = {
    capability: 'speech.tts',
    provider: 'volcengine',
    model: 'sk-live-super-secret-apikey-111',
    featureTag: 'Bearer super-secret-auth-header',
    consumer: 'member:eyJhbGciOiJIUzI1NiJ9',
    units: 50,
    latencyMs: 120,
    text: secrets[0],
    prompt: secrets[1],
    transcript: secrets[2],
    audio: Buffer.from('RAW_BINARY_AUDIO_SECRET'),
    audioBase64: secrets[3],
    apiKey: secrets[4],
    token: secrets[5],
    secret: secrets[6],
    password: secrets[7],
    authorization: secrets[8],
    cookie: secrets[9],
    extraNested: { nestedSecret: 'SHOULD_NOT_PERSIST' },
  };

  const sanitized = sanitizeUsageEvent(event, { now });
  assert.ok(sanitized);
  assert.equal(sanitized.model, '');
  assert.equal(sanitized.featureTag, 'general');
  assert.equal(sanitized.consumer, 'system');

  await recordCapabilityUsage(store, event, { now });
  const stored = await store.getCapabilityUsage(formatUtcDateKey(now));
  const serialized = JSON.stringify(stored);

  for (const forbidden of [...secrets, 'RAW_BINARY_AUDIO_SECRET', 'SHOULD_NOT_PERSIST', 'audioBase64', 'apiKey', 'password', 'authorization', 'cookie', 'transcript', 'prompt']) {
    assert.equal(serialized.includes(forbidden), false, `Stored usage JSON leaked forbidden content: ${forbidden}`);
  }
});

test('cost estimation and MAX_BUCKETS_PER_DAY overflow rollup stay bounded', async () => {
  assert.equal(estimateCapabilityCostCny({ capability: 'speech.asr.realtime', provider: 'volcengine', audioDurationMs: 3_600_000 }), 1);
  assert.equal(estimateCapabilityCostCny({ capability: 'speech.tts', provider: 'volcengine', units: 1000 }), 0.12);
  assert.equal(estimateCapabilityCostCny({ capability: 'speech.stt', provider: 'azure', audioDurationMs: 3_600_000 }), 7.2);
  assert.equal(estimateCapabilityCostCny({ capability: 'speech.token', provider: 'azure', units: 1 }), 0);

  const store = new MemoryStore();
  const now = Date.parse('2026-12-29T10:00:00.000Z');
  const events = [];
  for (let i = 0; i < MAX_BUCKETS_PER_DAY + 15; i += 1) {
    events.push({
      capability: 'speech.tts',
      provider: 'volcengine',
      featureTag: `tag_${i}`,
      consumer: 'member:owner',
      units: 10,
      latencyMs: 50,
    });
  }
  const res = await recordCapabilityUsageBatch(store, events, { now });
  assert.equal(res.ok, true);
  assert.equal(res.recorded, MAX_BUCKETS_PER_DAY + 15);

  const rawDay = await store.getCapabilityUsage(formatUtcDateKey(now));
  const bucketKeys = Object.keys(rawDay.value.buckets);
  assert.equal(bucketKeys.length, MAX_BUCKETS_PER_DAY);
  assert.ok(rawDay.value.buckets[OVERFLOW_BUCKET_KEY]);
  assert.equal(rawDay.value.buckets[OVERFLOW_BUCKET_KEY].calls, 16);

  const summary = await queryCapabilityUsage(store, { days: 1, now });
  assert.equal(summary.totals.calls, MAX_BUCKETS_PER_DAY + 15);
  assert.equal(summary.totals.units, (MAX_BUCKETS_PER_DAY + 15) * 10);
});

test('sliding-window rate limiter enforces 429 + Retry-After and recovers after window expiry', async () => {
  resetCapabilityGovernanceForTest();
  let clock = Date.parse('2026-12-29T11:00:00.000Z');
  const env = makeEnv({ HUB_CAPABILITY_RATE_LIMIT_PER_MIN: '2' });
  const store = await makeConfiguredVaultStore(env);
  const fetchImpl = makeSpeechFetch();

  const r1 = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', body: { text: 'hello', provider: 'azure' }, env }),
    { store, env, fetchImpl, nowImpl: () => clock },
  );
  const r2 = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', body: { text: 'world', provider: 'azure' }, env }),
    { store, env, fetchImpl, nowImpl: () => clock + 10_000 },
  );
  const r3 = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', body: { text: 'blocked', provider: 'azure' }, env }),
    { store, env, fetchImpl, nowImpl: () => clock + 20_000 },
  );

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);
  assert.equal(r3.jsonBody.code, 'CAPABILITY_RATE_LIMITED');
  assert.equal(Number(r3.headers['Retry-After']), 40);

  // Different capability for the same consumer is independent
  const tokRes = await handlePostSpeechToken(
    makeReq({ memberId: 'owner', body: { provider: 'azure' }, env }),
    { store, env, fetchImpl, nowImpl: () => clock + 20_000 },
  );
  assert.equal(tokRes.status, 200);

  // Advance past the first call's 60s window -> allowed again
  const r4 = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', body: { text: 'recovered', provider: 'azure' }, env }),
    { store, env, fetchImpl, nowImpl: () => clock + 60_001 },
  );
  assert.equal(r4.status, 200);

  // Direct helper check for remaining count
  const c = checkCapabilityRateLimit({ consumer: 'member:kid', capability: 'speech.stt', now: clock, limitPerMinute: 3 });
  assert.deepEqual(c, { allowed: true, limit: 3, remaining: 2, retryAfterSeconds: 0 });
  resetCapabilityGovernanceForTest();
});

test('dailyBudget soft-alert (warning 80%, exceeded 100% still 200) vs HUB_CAPABILITY_BUDGET_ENFORCE=1 hard gate (429)', async () => {
  resetCapabilityGovernanceForTest();
  const now = Date.parse('2026-12-29T12:00:00.000Z');
  const envSoft = makeEnv({ HUB_CAPABILITY_RATE_LIMIT_PER_MIN: '100' });
  const store = await makeConfiguredVaultStore(envSoft, { includeBillingBudget: 10 });
  const fetchImpl = makeSpeechFetch();

  // Spend 0 -> ok
  const bOk = await evaluateCapabilityBudget(store, { env: envSoft, now });
  assert.equal(bOk.status, 'ok');
  assert.equal(bOk.allowed, true);
  assert.equal(bOk.budgetCny, 10);

  // Seed 8.0 CNY -> warning (80%)
  await recordCapabilityUsage(store, { capability: 'speech.tts', provider: 'volcengine', consumer: 'member:owner', units: 1, estimatedCostCny: 8.0 }, { now });
  const warnRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', body: { text: 'hi', provider: 'azure' }, env: envSoft }),
    { store, env: envSoft, fetchImpl, nowImpl: () => now + 100 },
  );
  assert.equal(warnRes.status, 200);
  assert.equal(warnRes.headers['X-Capability-Budget-Status'], 'warning');

  // Seed another 2.5 CNY -> total >= 10.5 CNY -> exceeded (100%+)
  await recordCapabilityUsage(store, { capability: 'speech.tts', provider: 'volcengine', consumer: 'member:owner', units: 1, estimatedCostCny: 2.5 }, { now: now + 200 });

  // Soft-alert mode still returns 200 with X-Capability-Budget-Status: exceeded
  const softExceededRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', body: { text: 'still allowed', provider: 'azure' }, env: envSoft }),
    { store, env: envSoft, fetchImpl, nowImpl: () => now + 300 },
  );
  assert.equal(softExceededRes.status, 200);
  assert.equal(softExceededRes.headers['X-Capability-Budget-Status'], 'exceeded');

  // Hard-enforcement mode returns 429 CAPABILITY_BUDGET_EXCEEDED on TTS, STT, and Token
  const envHard = makeEnv({ HUB_CAPABILITY_RATE_LIMIT_PER_MIN: '100', HUB_CAPABILITY_BUDGET_ENFORCE: '1' });
  const hardTts = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', body: { text: 'blocked', provider: 'azure' }, env: envHard }),
    { store, env: envHard, fetchImpl, nowImpl: () => now + 400 },
  );
  assert.equal(hardTts.status, 429);
  assert.equal(hardTts.jsonBody.code, 'CAPABILITY_BUDGET_EXCEEDED');
  assert.equal(hardTts.headers['X-Capability-Budget-Status'], 'exceeded');

  const hardStt = await handlePostSpeechStt(
    makeReq({ memberId: 'owner', body: { audioBase64: Buffer.from('RIFF1234').toString('base64') }, env: envHard }),
    { store, env: envHard, fetchImpl, nowImpl: () => now + 500 },
  );
  assert.equal(hardStt.status, 429);
  assert.equal(hardStt.jsonBody.code, 'CAPABILITY_BUDGET_EXCEEDED');

  const hardTok = await handlePostSpeechToken(
    makeReq({ memberId: 'owner', body: { provider: 'azure' }, env: envHard }),
    { store, env: envHard, fetchImpl, nowImpl: () => now + 600 },
  );
  assert.equal(hardTok.status, 429);
  assert.equal(hardTok.jsonBody.code, 'CAPABILITY_BUDGET_EXCEEDED');

  // Env HUB_CAPABILITY_DAILY_BUDGET_CNY overrides Vault budget
  const envHigherBudget = makeEnv({ HUB_CAPABILITY_DAILY_BUDGET_CNY: '100', HUB_CAPABILITY_BUDGET_ENFORCE: 'true' });
  const higherCheck = await evaluateCapabilityBudget(store, { env: envHigherBudget, now: now + 700 });
  assert.equal(higherCheck.status, 'ok');
  assert.equal(higherCheck.allowed, true);
  assert.equal(higherCheck.budgetCny, 100);
  resetCapabilityGovernanceForTest();
});

test('GET /api/capabilities/usage enforces Owner-only auth and aggregates speech API + gameTts accurately', async () => {
  resetCapabilityGovernanceForTest();
  const now = Date.parse('2026-12-29T14:00:00.000Z');
  const env = makeEnv({ HUB_CAPABILITY_DAILY_BUDGET_CNY: '20' });
  const store = await makeConfiguredVaultStore(env);
  const fetchImpl = makeSpeechFetch();

  // 401 unauthenticated, 403 non-owner
  const unauth = await handleGetCapabilityUsage(makeReq({ env }), { store, env, now });
  assert.equal(unauth.status, 401);
  const nonOwner = await handleGetCapabilityUsage(makeReq({ memberId: 'kid', env }), { store, env, now });
  assert.equal(nonOwner.status, 403);

  // Trigger speech TTS, STT, Token, and gameTts
  const ttsRes = await handlePostSpeechTts(
    makeReq({ memberId: 'owner', body: { text: '你好世界', provider: 'volcengine', featureTag: 'chat_voice' }, env }),
    { store, env, fetchImpl, nowImpl: () => now },
  );
  assert.equal(ttsRes.status, 200);

  const sttRes = await handlePostSpeechStt(
    makeReq({ hostToken: 'alpha-host-token', body: { audioBase64: Buffer.alloc(6400).toString('base64'), featureTag: 'voice_note' }, env }),
    { store, env, fetchImpl, nowImpl: () => now },
  );
  assert.equal(sttRes.status, 200);

  const tokRes = await handlePostSpeechToken(
    makeReq({ memberId: 'owner', body: { provider: 'azure' }, env }),
    { store, env, fetchImpl, nowImpl: () => now },
  );
  assert.equal(tokRes.status, 200);

  const gameRes = await synthesizeGameVaultTts({
    store,
    env,
    text: '天黑请闭眼',
    fetchImpl,
    nowImpl: () => now,
  });
  assert.equal(gameRes.status, 200);

  const usageRes = await handleGetCapabilityUsage(
    makeReq({ url: 'http://localhost/api/capabilities/usage?days=3', memberId: 'owner', env }),
    { store, env, now },
  );
  assert.equal(usageRes.status, 200);
  assert.equal(usageRes.headers['Cache-Control'], 'no-store');
  assert.equal(usageRes.jsonBody.ok, true);
  assert.equal(usageRes.jsonBody.days, 3);
  assert.equal(usageRes.jsonBody.daily.length, 3);
  assert.equal(usageRes.jsonBody.totals.calls, 4);
  assert.equal(usageRes.jsonBody.byCapability['speech.tts'].calls, 2);
  assert.equal(usageRes.jsonBody.byCapability['speech.tts'].units, 9); // 4 + 5 chars, zero double-counting
  assert.equal(usageRes.jsonBody.byCapability['speech.stt'].calls, 1);
  assert.equal(usageRes.jsonBody.byCapability['speech.stt'].units, 6400);
  assert.equal(usageRes.jsonBody.byCapability['speech.stt'].audioDurationMs, 3600);
  assert.equal(usageRes.jsonBody.byCapability['speech.token'].calls, 1);
  assert.equal(usageRes.jsonBody.byFeatureTag.game_tts.calls, 1);
  assert.equal(usageRes.jsonBody.byConsumer.game_tts.calls, 1);
  assert.equal(usageRes.jsonBody.byConsumer['member:owner'].calls, 2);
  assert.equal(usageRes.jsonBody.byConsumer['host:host-alpha'].calls, 1);
  assert.equal(usageRes.jsonBody.budget.status, 'ok');
  assert.equal(usageRes.jsonBody.budget.budgetCny, 20);

  // Days clamping: >30 clamped to 30
  const clamped = await handleGetCapabilityUsage(
    makeReq({ url: 'http://localhost/api/capabilities/usage?days=999', memberId: 'owner', env }),
    { store, env, now },
  );
  assert.equal(clamped.jsonBody.days, 30);
  assert.equal(clamped.jsonBody.daily.length, 30);
  resetCapabilityGovernanceForTest();
});

test('POST /api/devices/heartbeat ingests capabilityUsageDelta under gateway:<hostId> and ignores malformed/oversized deltas safely', async () => {
  resetCapabilityGovernanceForTest();
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevHosts = process.env.HUB_HOST_TOKENS_JSON;
  const env = makeEnv();
  const store = new MemoryStore();
  resetStoreForTest(store);
  process.env.HUB_SESSION_SECRET = env.HUB_SESSION_SECRET;
  process.env.HUB_MEMBERS_JSON = env.HUB_MEMBERS_JSON;
  process.env.HUB_HOST_TOKENS_JSON = env.HUB_HOST_TOKENS_JSON;

  try {
    // 1. Valid deltas + spoofed consumer/cost + malformed entries + >24 entries cap
    const deltas = [
      {
        capability: 'speech.asr.realtime',
        provider: 'volcengine',
        model: 'seed-asr-realtime-2.0',
        featureTag: 'stackchan_voice',
        consumer: 'member:owner', // MUST be overridden to gateway:stackchan-gw
        estimatedCostCny: 9999, // MUST be ignored and computed server-side
        calls: 3,
        errors: 1,
        audioDurationMs: 180_000, // 3 min => 0.05 CNY
        totalLatencyMs: 900,
        maxLatencyMs: 420,
        transcript: 'RAW_VOICE_SHOULD_BE_STRIPPED',
      },
      null,
      'not-an-object',
      { capability: 'invalid spaces!!', calls: 5 },
    ];
    // Pad past 24 entries: entries at index 4..29 (26 more entries => only indices 0..23 processed)
    for (let i = 0; i < 26; i += 1) {
      deltas.push({
        capability: 'speech.tts',
        provider: 'volcengine',
        featureTag: 'stackchan_tts',
        calls: 1,
        units: 100,
      });
    }

    const hbRes = await handlePostDeviceHeartbeat({
      headers: { 'x-hub-host-token': 'gw-host-token' },
      async json() {
        return {
          deviceId: 'stackchan-desk',
          displayName: 'StackChan Desk',
          capabilityUsageDelta: deltas,
        };
      },
    });
    assert.equal(hbRes.status, 200);
    assert.equal(hbRes.jsonBody.ok, true);

    const usageRes = await handleGetCapabilityUsage(
      makeReq({ url: 'http://localhost/api/capabilities/usage?days=1', memberId: 'owner', env }),
      { store, env },
    );
    assert.equal(usageRes.status, 200);
    // Index 0 (3 calls ASR) + indices 4..23 (20 calls TTS) = 23 calls; indices 24..29 ignored by 24-entry cap
    assert.equal(usageRes.jsonBody.byConsumer['gateway:stackchan-gw'].calls, 23);
    assert.equal(usageRes.jsonBody.byConsumer['member:owner'], undefined);
    assert.equal(usageRes.jsonBody.byCapability['speech.asr.realtime'].calls, 3);
    assert.equal(usageRes.jsonBody.byCapability['speech.asr.realtime'].errors, 1);
    assert.equal(usageRes.jsonBody.byCapability['speech.asr.realtime'].estimatedCostCny, 0.05);
    assert.equal(usageRes.jsonBody.byCapability['speech.tts'].calls, 20);
    assert.equal(usageRes.jsonBody.byCapability['speech.tts'].units, 2000);

    // Ensure raw transcript never entered storage
    const todayRaw = JSON.stringify(await store.getCapabilityUsage(formatUtcDateKey(Date.now())));
    assert.equal(todayRaw.includes('RAW_VOICE_SHOULD_BE_STRIPPED'), false);

    // 2. Completely non-array / garbage capabilityUsageDelta never rejects heartbeat
    const hbBad = await handlePostDeviceHeartbeat({
      headers: { 'x-hub-host-token': 'gw-host-token' },
      async json() {
        return {
          deviceId: 'stackchan-desk',
          capabilityUsageDelta: { broken: true },
        };
      },
    });
    assert.equal(hbBad.status, 200);
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevHosts === undefined) delete process.env.HUB_HOST_TOKENS_JSON;
    else process.env.HUB_HOST_TOKENS_JSON = prevHosts;
    resetCapabilityGovernanceForTest();
  }
});

test('Critic Round 1 regressions: gameTts enforces dailyBudget + X-Capability-Budget-Status, and speech.asr byte-rate fallback estimates cost when audioDurationMs is 0', async () => {
  resetCapabilityGovernanceForTest();
  const { synthesizeGameVaultTts } = require('../src/lib/gameTts');
  const { estimateCapabilityCostCny, recordCapabilityUsage } = require('../src/lib/capabilityUsage');
  const { encryptFields } = require('../src/lib/capabilityVault');

  // 1. speech.asr byte-rate fallback estimates cost cleanly even when audioDurationMs === 0
  const asrEst = estimateCapabilityCostCny({ capability: 'speech.asr', provider: 'azure', units: 320_000, audioDurationMs: 0 });
  assert.equal(asrEst, 0.02);
  const volcAsrEst = estimateCapabilityCostCny({ capability: 'speech.asr', provider: 'volcengine', units: 320_000, audioDurationMs: 0 });
  assert.equal(volcAsrEst, 0.002778);

  // 2. synthesizeGameVaultTts attaches X-Capability-Budget-Status in soft mode and blocks with 429 when enforceHard is enabled
  const secret = 'test-vault-secret-for-game-budget-012345';
  const store = new MemoryStore();
  await store.saveCapabilityVault(undefined, {
    keys: {
      volcengine_speech: {
        keyId: 'volcengine_speech',
        encrypted: encryptFields({ apiKey: 'volc-game-key' }, secret),
        verified: { ok: true, capabilities: { tts: true, realtimeAsr: true } },
      },
    },
  });
  const now = Date.parse('2026-12-29T10:00:00.000Z');
  await recordCapabilityUsage(store, {
    capability: 'speech.tts',
    provider: 'volcengine',
    units: 100_000,
    estimatedCostCny: 50,
  }, { now });

  let fetchCalls = 0;
  const fakeFetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      async text() {
        return `${JSON.stringify({ event: 'audio', audio: Buffer.from('mp3').toString('base64') })}\n`;
      },
    };
  };

  // Soft-alert mode -> 200 + X-Capability-Budget-Status: exceeded
  const softEnv = { HUB_VAULT_KEY: secret, HUB_CAPABILITY_DAILY_BUDGET_CNY: '1' };
  const softRes = await synthesizeGameVaultTts({
    store,
    env: softEnv,
    text: '天黑请闭眼',
    fetchImpl: fakeFetch,
    nowImpl: () => now,
  });
  assert.equal(softRes.status, 200);
  assert.equal(softRes.headers['X-Capability-Budget-Status'], 'exceeded');
  assert.equal(fetchCalls, 1);

  // Hard-enforce mode -> 429 CAPABILITY_BUDGET_EXCEEDED without calling upstream fetch
  const hardEnv = { ...softEnv, HUB_CAPABILITY_BUDGET_ENFORCE: '1' };
  const hardRes = await synthesizeGameVaultTts({
    store,
    env: hardEnv,
    text: '天亮了',
    fetchImpl: fakeFetch,
    nowImpl: () => now,
  });
  assert.equal(hardRes.status, 429);
  assert.equal(hardRes.jsonBody.code, 'CAPABILITY_BUDGET_EXCEEDED');
  assert.equal(hardRes.headers['X-Capability-Budget-Status'], 'exceeded');
  assert.equal(fetchCalls, 1);
});
