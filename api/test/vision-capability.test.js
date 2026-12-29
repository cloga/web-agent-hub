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
const { MemoryStore } = require('../src/lib/store');
const {
  CAPABILITY_DOMAINS,
  isPublicVisionHostname,
  isPrivateOrReservedIp,
  verifyVisionHostnameDns,
  parseVisionBaseUrl,
} = require('../src/lib/capabilityRegistry');
const {
  CAPABILITY_KEY_TEMPLATES,
  encryptFields,
  resolveVisionConfigWithVault,
} = require('../src/lib/capabilityVault');
const { handlePutCapabilityKey } = require('../src/functions/capabilityVault');
const {
  DISALLOWED_USAGE_FIELDS,
  estimateCapabilityCostCny,
  formatUtcDateKey,
  recordCapabilityUsage,
  queryCapabilityUsage,
} = require('../src/lib/capabilityUsage');
const { resetCapabilityGovernanceForTest } = require('../src/lib/capabilityGovernance');
const {
  MAX_VISION_IMAGE_BYTES,
  detectImageMimeFromMagicBytes,
  analyzeVision,
} = require('../src/lib/visionBroker');
const { handlePostVisionAnalyze } = require('../src/functions/vision');

const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const VALID_WEBP = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

function makeEnv(extra = {}) {
  return {
    HUB_SESSION_SECRET: 'vision-capability-unit-test-secret-key',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'kid', role: 'kid', allowedHosts: ['host-alpha'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'host-alpha': 'alpha-host-token',
    }),
    ...extra,
  };
}

function makeReq({
  url = 'http://localhost/api/capabilities/vision/analyze',
  params = {},
  memberId = '',
  hostToken = '',
  body = undefined,
  env = makeEnv(),
} = {}) {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  process.env.HUB_SESSION_SECRET = env.HUB_SESSION_SECRET;
  try {
    const headers = {};
    if (memberId) headers.cookie = buildSessionCookie(signSessionToken(memberId)).split(';')[0];
    if (hostToken) headers['x-hub-host-token'] = hostToken;
    return {
      url,
      params,
      headers,
      async json() {
        if (body instanceof Error) throw body;
        return body;
      },
    };
  } finally {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
  }
}

async function makeStoreWithVision(env, {
  apiKey = 'sk-vision-secret-99887766',
  baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  model = 'qwen-vl-plus',
  dailyBudget = null,
} = {}) {
  const store = new MemoryStore();
  const secret = env.HUB_VAULT_KEY || env.HUB_SESSION_SECRET;
  const keys = {
    vision_model: {
      keyId: 'vision_model',
      encrypted: encryptFields({ apiKey, baseUrl, model }, secret),
      updatedAt: '2026-12-29T00:00:00.000Z',
      updatedBy: 'owner',
    },
  };
  if (dailyBudget !== null) {
    keys.volcengine_billing = {
      keyId: 'volcengine_billing',
      encrypted: encryptFields({
        accessKeyId: 'AKLT_VISION',
        secretAccessKey: 'SECRET_VISION',
        dailyBudget: String(dailyBudget),
      }, secret),
      updatedAt: '2026-12-29T00:00:00.000Z',
      updatedBy: 'owner',
    };
  }
  await store.saveCapabilityVault(undefined, { keys });
  return store;
}

function makeVisionFetch(responseContent, { status = 200, calls = [], rawText = null, usage = { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 } } = {}) {
  return async (url, init) => {
    calls.push({ url: String(url), init, body: init?.body ? JSON.parse(init.body) : null });
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        if (rawText !== null) return rawText;
        return JSON.stringify({
          choices: [{ message: { content: responseContent } }],
          usage,
        });
      },
    };
  };
}

test('registers POST capabilities/vision/analyze route, capability domain, and vision_model Vault template', () => {
  const routes = registeredRoutes.map((r) => `${r.methods.join(',')} ${r.route}`);
  assert.ok(routes.includes('POST capabilities/vision/analyze'));
  assert.equal(CAPABILITY_DOMAINS['vision.analyze'].modality, 'vision');
  assert.equal(CAPABILITY_DOMAINS['vision.analyze'].route, 'POST /api/capabilities/vision/analyze');
  assert.deepEqual(CAPABILITY_KEY_TEMPLATES.vision_model.fields, ['apiKey', 'baseUrl', 'model']);
  assert.deepEqual(CAPABILITY_KEY_TEMPLATES.vision_model.secretFields, ['apiKey']);
  for (const field of ['image', 'imageBase64', 'imageUrl', 'dataUrl', 'response', 'content']) {
    assert.equal(DISALLOWED_USAGE_FIELDS.has(field), true, `Missing disallowed usage field: ${field}`);
  }
});

test('auth and config-first 503 VISION_NOT_CONFIGURED (never borrows speech/billing keys or process.env)', async () => {
  resetCapabilityGovernanceForTest();
  const env = makeEnv({
    OPENAI_API_KEY: 'sk-env-should-never-be-read',
    VISION_API_KEY: 'sk-env-vision-ignored',
    VISION_BASE_URL: 'https://api.openai.com/v1',
    VISION_MODEL: 'gpt-4o-mini',
  });
  const store = new MemoryStore();
  // Configure speech + billing keys only (no vision_model)
  await store.saveCapabilityVault(undefined, {
    keys: {
      azure_speech: {
        keyId: 'azure_speech',
        encrypted: encryptFields({ key: 'az-key', region: 'eastus' }, env.HUB_SESSION_SECRET),
      },
    },
  });

  // 401 when unauthenticated
  const unauth = await handlePostVisionAnalyze(
    makeReq({ body: { imageBase64: VALID_JPEG.toString('base64'), prompt: 'Describe' }, env }),
    { store, env },
  );
  assert.equal(unauth.status, 401);

  // Member cookie -> 503 VISION_NOT_CONFIGURED when vision_model absent
  const memberRes = await handlePostVisionAnalyze(
    makeReq({ memberId: 'owner', body: { imageBase64: VALID_JPEG.toString('base64'), prompt: 'Describe' }, env }),
    { store, env },
  );
  assert.equal(memberRes.status, 503);
  assert.equal(memberRes.jsonBody.ok, false);
  assert.equal(memberRes.jsonBody.code, 'VISION_NOT_CONFIGURED');
  assert.ok(memberRes.jsonBody.error);
  assert.ok(memberRes.jsonBody.hint);
  assert.equal(memberRes.headers['X-Capability-Budget-Status'], 'ok');

  // Host token -> also authenticates and gets 503 VISION_NOT_CONFIGURED
  const hostRes = await handlePostVisionAnalyze(
    makeReq({ hostToken: 'alpha-host-token', body: { imageBase64: VALID_JPEG.toString('base64'), prompt: 'Describe' }, env }),
    { store, env },
  );
  assert.equal(hostRes.status, 503);
  assert.equal(hostRes.jsonBody.code, 'VISION_NOT_CONFIGURED');

  // Vault cache + fail-closed when vault secret missing
  const missingSecret = await resolveVisionConfigWithVault(store, {});
  assert.equal(missingSecret.ok, false);
  assert.equal(missingSecret.error.code, 'VAULT_SECRET_MISSING');
  resetCapabilityGovernanceForTest();
});

test('SSRF protection rejects untrusted URLs on BOTH Vault save (422) and visionBroker (503 fail-closed)', async () => {
  const env = makeEnv();
  const store = new MemoryStore();

  const untrustedUrls = [
    'http://api.example.com/v1',
    'https://127.0.0.1/v1',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/v1',
    'https://172.16.0.1/v1',
    'https://192.168.1.1/v1',
    'https://100.64.0.1/v1',
    'https://0.0.0.0/v1',
    'https://[::1]/v1',
    'https://[fc00::1]/v1',
    'https://[fe80::1]/v1',
    'https://[::ffff:127.0.0.1]/v1',
    'https://user:pass@api.example.com/v1',
    'https://localhost/v1',
    'https://api.localhost/v1',
    'https://internal.local/v1',
    'https://vlm.internal/v1',
    'https://nas.lan/v1',
    'https://router.home.arpa/v1',
    'https://api.example.com/v1?inject=1',
    'https://api.example.com/v1?',
    'https://api.example.com/v1#',
    'https://api.example.com/v1#frag',
    'https://api.example.com:8443/v1',
    'https://metadata.goog/computeMetadata/v1',
    'https://metadata.google.internal/computeMetadata/v1',
    'https://0x7f000001/v1',
    'https://2130706433/v1',
    'https://127.1/v1',
    'https://[::ffff:192.168.1.1]/v1',
    'ftp://api.example.com/v1',
  ];

  let fetchCalled = false;
  const neverFetch = async () => {
    fetchCalled = true;
    throw new Error('fetch should never be called for untrusted baseUrl');
  };

  for (const badUrl of untrustedUrls) {
    assert.equal(parseVisionBaseUrl(badUrl), '', `Expected parseVisionBaseUrl to reject: ${badUrl}`);

    // Vault PUT must reject with 422 BEFORE saving
    const putRes = await handlePutCapabilityKey(
      makeReq({
        memberId: 'owner',
        params: { keyId: 'vision_model' },
        body: { fields: { apiKey: 'sk-valid-key', baseUrl: badUrl, model: 'qwen-vl-plus' } },
        env,
      }),
      { store, env },
    );
    assert.equal(putRes.status, 422, `Expected Vault save 422 for ${badUrl}`);

    // Direct visionBroker call must ALSO fail-closed with 503 VISION_NOT_CONFIGURED
    const brokerRes = await analyzeVision(
      { imageBuffer: VALID_JPEG, prompt: 'Check posture' },
      { config: { apiKey: 'sk-valid-key', baseUrl: badUrl, model: 'qwen-vl-plus' }, fetchImpl: neverFetch },
    );
    assert.equal(brokerRes.ok, false);
    assert.equal(brokerRes.status, 503, `Expected broker fail-closed 503 for ${badUrl}`);
    assert.equal(brokerRes.code, 'VISION_NOT_CONFIGURED');
  }
  assert.equal(fetchCalled, false);

  // Confirm nothing was saved to Vault
  const vaultSnap = await store.getCapabilityVault();
  assert.equal(vaultSnap.value?.keys?.vision_model, undefined);

  // Invalid model & missing apiKey also return 422 on Vault save
  const badModelRes = await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'vision_model' },
      body: { fields: { apiKey: 'sk-valid-key', baseUrl: 'https://api.example.com/v1', model: 'bad model with spaces' } },
      env,
    }),
    { store, env, lookupImpl: publicLookup },
  );
  assert.equal(badModelRes.status, 422);

  const missingKeyRes = await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'vision_model' },
      body: { fields: { apiKey: '', baseUrl: 'https://api.example.com/v1', model: 'qwen-vl-plus' } },
      env,
    }),
    { store, env, lookupImpl: publicLookup },
  );
  assert.equal(missingKeyRes.status, 422);

  // DNS-based SSRF (public hostname resolving to private/loopback/metadata/mixed IPs or DNS failure)
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('10.20.30.40'), true);
  assert.equal(isPrivateOrReservedIp('100.64.1.2'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('fd00::1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);

  const dnsSsrfCases = [
    ['loopback A', async () => [{ address: '127.0.0.1', family: 4 }]],
    ['metadata A', async () => [{ address: '169.254.169.254', family: 4 }]],
    ['mixed public+private A', async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.2', family: 4 }]],
    ['IPv6 mapped metadata', async () => [{ address: '::ffff:169.254.169.254', family: 6 }]],
    ['IPv6 ULA', async () => [{ address: 'fd12:3456::1', family: 6 }]],
    ['DNS lookup error', async () => { throw new Error('ENOTFOUND'); }],
    ['DNS empty', async () => []],
  ];
  for (const [label, badLookup] of dnsSsrfCases) {
    const dnsRes = await verifyVisionHostnameDns('rebind.example.com', { lookupImpl: badLookup });
    assert.equal(dnsRes.ok, false, `Expected DNS SSRF check to reject: ${label}`);

    const putDnsRes = await handlePutCapabilityKey(
      makeReq({
        memberId: 'owner',
        params: { keyId: 'vision_model' },
        body: { fields: { apiKey: 'sk-valid-key', baseUrl: 'https://rebind.example.com/v1', model: 'qwen-vl-plus' } },
        env,
      }),
      { store, env, lookupImpl: badLookup },
    );
    assert.equal(putDnsRes.status, 422, `Expected Vault save 422 for DNS SSRF: ${label}`);

    const brokerDnsRes = await analyzeVision(
      { imageBuffer: VALID_JPEG, prompt: 'Check posture' },
      { config: { apiKey: 'sk-valid-key', baseUrl: 'https://rebind.example.com/v1', model: 'qwen-vl-plus' }, fetchImpl: neverFetch, lookupImpl: badLookup },
    );
    assert.equal(brokerDnsRes.ok, false);
    assert.equal(brokerDnsRes.status, 503, `Expected broker fail-closed 503 for DNS SSRF: ${label}`);
    assert.equal(brokerDnsRes.code, 'VISION_NOT_CONFIGURED');
  }
  assert.equal(fetchCalled, false);

  // Valid public HTTPS baseUrl saves cleanly and strips trailing slash on parse
  assert.equal(isPublicVisionHostname('dashscope.aliyuncs.com'), true);
  assert.equal(isPublicVisionHostname('127.0.0.1'), false);
  assert.equal(isPublicVisionHostname('internal.local'), false);
  assert.equal(isPublicVisionHostname('metadata.goog'), false);
  assert.equal(parseVisionBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1/'), 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(parseVisionBaseUrl('https://dashscope.aliyuncs.com:443/compatible-mode/v1/'), 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(parseVisionBaseUrl('http://127.0.0.1:8080/v1/', { allowLoopbackHttp: true }), 'http://127.0.0.1:8080/v1');

  const okPutRes = await handlePutCapabilityKey(
    makeReq({
      memberId: 'owner',
      params: { keyId: 'vision_model' },
      body: { fields: { apiKey: 'sk-public-vlm-key-1234', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/', model: 'Qwen/Qwen2.5-VL-7B-Instruct' } },
      env,
    }),
    { store, env, lookupImpl: publicLookup },
  );
  assert.equal(okPutRes.status, 200);
  assert.equal(okPutRes.jsonBody.key.configured, true);
  assert.equal(okPutRes.jsonBody.key.verified.capabilities.visionAnalyze, true);

  // Production HTTPS transport pins verified DNS IP via custom lookup and rejects 3xx redirects (closes DNS rebinding TOCTOU)
  const { EventEmitter } = require('node:events');
  let capturedReqOpts = null;
  const mockPinnedHttps = (statusCode, responsePayload) => (opts, onResp) => {
    capturedReqOpts = opts;
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = statusCode;
      res.resume = () => {};
      res.destroy = () => {};
      onResp(res);
      if (responsePayload !== undefined) res.emit('data', Buffer.from(responsePayload));
      res.emit('end');
    };
    return req;
  };
  const pinnedOk = await analyzeVision(
    { imageBuffer: VALID_JPEG, prompt: 'Check pinned IP' },
    {
      config: { apiKey: 'sk-pinned-key', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-vl-plus' },
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      httpsRequestImpl: mockPinnedHttps(200, JSON.stringify({ choices: [{ message: { content: 'pinned-ok' } }] })),
    },
  );
  assert.equal(pinnedOk.ok, true);
  assert.equal(pinnedOk.text, 'pinned-ok');
  assert.equal(capturedReqOpts.servername, 'dashscope.aliyuncs.com');
  await new Promise((resolve, reject) => {
    capturedReqOpts.lookup('dashscope.aliyuncs.com', {}, (err, addr, fam) => {
      if (err) return reject(err);
      assert.equal(addr, '93.184.216.34');
      assert.equal(fam, 4);
      resolve();
    });
  });

  const pinnedRedirect = await analyzeVision(
    { imageBuffer: VALID_JPEG, prompt: 'Check redirect' },
    {
      config: { apiKey: 'sk-pinned-key', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-vl-plus' },
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      httpsRequestImpl: mockPinnedHttps(302),
    },
  );
  assert.equal(pinnedRedirect.ok, false);
  assert.equal(pinnedRedirect.code, 'VISION_NETWORK_ERROR');
  assert.ok(pinnedRedirect.error.includes('redirect'));
});

test('magic-byte validation accepts JPEG/PNG/WebP and rejects bogus text/HTML, mismatched MIME, and >2MiB payloads', async () => {
  resetCapabilityGovernanceForTest();
  const env = makeEnv();
  const store = await makeStoreWithVision(env);

  assert.equal(detectImageMimeFromMagicBytes(VALID_JPEG), 'image/jpeg');
  assert.equal(detectImageMimeFromMagicBytes(VALID_PNG), 'image/png');
  assert.equal(detectImageMimeFromMagicBytes(VALID_WEBP), 'image/webp');
  assert.equal(detectImageMimeFromMagicBytes(Buffer.from('<html><body>not an image</body></html>')), '');

  for (const [label, buf, expectedMime] of [
    ['jpeg', VALID_JPEG, 'image/jpeg'],
    ['png', VALID_PNG, 'image/png'],
    ['webp', VALID_WEBP, 'image/webp'],
  ]) {
    const calls = [];
    const res = await handlePostVisionAnalyze(
      makeReq({
        memberId: 'owner',
        body: { imageBase64: buf.toString('base64'), prompt: 'Inspect image', responseFormat: 'text' },
        env,
      }),
      { store, env, fetchImpl: makeVisionFetch(`ok-${label}`, { calls }), lookupImpl: publicLookup },
    );
    assert.equal(res.status, 200, label);
    assert.equal(res.jsonBody.text, `ok-${label}`);
    assert.equal(res.jsonBody.parsedJson, undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.redirect, 'error');
    const imgUrl = calls[0].body.messages[0].content[1].image_url.url;
    assert.ok(imgUrl.startsWith(`data:${expectedMime};base64,`), `Expected ${expectedMime} data URL`);
  }

  // Bogus HTML payload -> 400 INVALID_IMAGE
  const htmlRes = await handlePostVisionAnalyze(
    makeReq({
      memberId: 'owner',
      body: { imageBase64: Buffer.from('<html><script>alert(1)</script></html>').toString('base64'), prompt: 'Describe' },
      env,
    }),
    { store, env },
  );
  assert.equal(htmlRes.status, 400);
  assert.equal(htmlRes.jsonBody.code, 'INVALID_IMAGE');

  // Mismatched declared mimeType -> 400 INVALID_IMAGE
  const mismatchRes = await handlePostVisionAnalyze(
    makeReq({
      memberId: 'owner',
      body: { imageBase64: VALID_JPEG.toString('base64'), mimeType: 'image/png', prompt: 'Describe' },
      env,
    }),
    { store, env },
  );
  assert.equal(mismatchRes.status, 400);
  assert.equal(mismatchRes.jsonBody.code, 'INVALID_IMAGE');

  // Oversized (>2 MiB) image -> 413 IMAGE_TOO_LARGE
  const oversized = Buffer.alloc(MAX_VISION_IMAGE_BYTES + 16, 0x00);
  VALID_JPEG.copy(oversized, 0);
  const bigRes = await handlePostVisionAnalyze(
    makeReq({
      memberId: 'owner',
      body: { imageBase64: oversized.toString('base64'), prompt: 'Describe' },
      env,
    }),
    { store, env },
  );
  assert.equal(bigRes.status, 413);
  assert.equal(bigRes.jsonBody.code, 'IMAGE_TOO_LARGE');

  // Empty prompt -> 400 INVALID_PROMPT
  const emptyPrompt = await handlePostVisionAnalyze(
    makeReq({
      memberId: 'owner',
      body: { imageBase64: VALID_JPEG.toString('base64'), prompt: '   ' },
      env,
    }),
    { store, env },
  );
  assert.equal(emptyPrompt.status, 400);
  assert.equal(emptyPrompt.jsonBody.code, 'INVALID_PROMPT');
  resetCapabilityGovernanceForTest();
});

test('JSON response parsing (raw JSON, fenced JSON, array content parts) and secret redaction on upstream errors', async () => {
  resetCapabilityGovernanceForTest();
  const env = makeEnv();
  const secretKey = 'sk-super-secret-vlm-token-4242';
  const store = await makeStoreWithVision(env, { apiKey: secretKey });

  // 1. Raw JSON response
  const calls1 = [];
  const rawJsonRes = await handlePostVisionAnalyze(
    makeReq({
      hostToken: 'alpha-host-token',
      body: { imageBase64: VALID_JPEG.toString('base64'), prompt: 'Return JSON', responseFormat: 'json', maxTokens: 128 },
      env,
    }),
    { store, env, fetchImpl: makeVisionFetch('{"posture":"good","distanceCm":38}', { calls: calls1 }), lookupImpl: publicLookup },
  );
  assert.equal(rawJsonRes.status, 200);
  assert.equal(rawJsonRes.jsonBody.capability, 'vision.analyze');
  assert.deepEqual(rawJsonRes.jsonBody.parsedJson, { posture: 'good', distanceCm: 38 });
  assert.deepEqual(calls1[0].body.response_format, { type: 'json_object' });
  assert.equal(calls1[0].body.max_tokens, 128);
  assert.ok(rawJsonRes.headers['X-Vision-Latency-Ms']);

  // 2. Markdown-fenced JSON inside array-of-text-parts content
  const fencedParts = [
    { type: 'text', text: '```json\n' },
    { type: 'text', text: '{"posture":"slouching","confidence":0.91}\n```' },
  ];
  const fencedRes = await handlePostVisionAnalyze(
    makeReq({
      memberId: 'owner',
      body: { imageBase64: VALID_PNG.toString('base64'), prompt: 'Return JSON', responseFormat: 'json' },
      env,
    }),
    { store, env, fetchImpl: makeVisionFetch(fencedParts), lookupImpl: publicLookup },
  );
  assert.equal(fencedRes.status, 200);
  assert.deepEqual(fencedRes.jsonBody.parsedJson, { posture: 'slouching', confidence: 0.91 });

  // 3. Upstream error echoing apiKey MUST redact secret completely
  const errRes = await handlePostVisionAnalyze(
    makeReq({
      memberId: 'owner',
      body: { imageBase64: VALID_JPEG.toString('base64'), prompt: 'Describe' },
      env,
    }),
    {
      store,
      env,
      lookupImpl: publicLookup,
      fetchImpl: makeVisionFetch('', {
        status: 401,
        rawText: JSON.stringify({ error: { message: `Invalid key ${secretKey} rejected by upstream` } }),
      }),
    },
  );
  assert.equal(errRes.status, 502);
  assert.equal(errRes.jsonBody.code, 'VISION_UPSTREAM_ERROR');
  assert.equal(errRes.jsonBody.upstreamStatus, 401);
  assert.equal(JSON.stringify(errRes.jsonBody).includes(secretKey), false, 'apiKey leaked in error body');
  assert.ok(errRes.jsonBody.error.includes('[REDACTED]'));

  // 4. Timeout aborts cleanly and returns 504 VISION_UPSTREAM_TIMEOUT
  const slowFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
  });
  const timeoutRes = await handlePostVisionAnalyze(
    makeReq({
      memberId: 'owner',
      body: { imageBase64: VALID_JPEG.toString('base64'), prompt: 'Slow call' },
      env,
    }),
    { store, env, fetchImpl: slowFetch, lookupImpl: publicLookup, timeoutMs: 60 },
  );
  assert.equal(timeoutRes.status, 504);
  assert.equal(timeoutRes.jsonBody.code, 'VISION_UPSTREAM_TIMEOUT');

  // 5. Vault 30s TTL cache avoids redundant reads and invalidates on upsert
  let vaultReads = 0;
  const origGetVault = store.getCapabilityVault.bind(store);
  store.getCapabilityVault = async () => {
    vaultReads += 1;
    return origGetVault();
  };
  const t0 = Date.parse('2026-12-29T16:00:00.000Z');
  const firstRead = await resolveVisionConfigWithVault(store, env, { now: t0 });
  const secondRead = await resolveVisionConfigWithVault(store, env, { now: t0 + 10_000 });
  assert.equal(firstRead.configured, true);
  assert.equal(secondRead.configured, true);
  assert.equal(vaultReads, 1);

  const afterExpiry = await resolveVisionConfigWithVault(store, env, { now: t0 + 31_000 });
  assert.equal(afterExpiry.configured, true);
  assert.equal(vaultReads, 2);
  resetCapabilityGovernanceForTest();
});

test('governance: 429 CAPABILITY_RATE_LIMITED + Retry-After, dailyBudget soft/hard gate, and privacy-safe usage attribution', async () => {
  resetCapabilityGovernanceForTest();
  const now = Date.parse('2026-12-29T15:00:00.000Z');
  const secretKey = 'sk-privacy-check-vlm-key-7777';
  const secretPrompt = 'SENSITIVE_USER_PROMPT_HOMEWORK_PHOTO_999';
  const secretResponseText = 'PRIVATE_VLM_RESPONSE_CONTENT_888';
  const imageBase64 = VALID_JPEG.toString('base64');

  // Verify cost scaling across multi-call batches
  assert.equal(estimateCapabilityCostCny({ capability: 'vision.analyze', calls: 1 }), 0.002);
  assert.equal(estimateCapabilityCostCny({ capability: 'vision.analyze', calls: 5 }), 0.01);

  // 1. Rate limiting (limit=2/min)
  const envRate = makeEnv({ HUB_CAPABILITY_RATE_LIMIT_PER_MIN: '2' });
  const rateStore = await makeStoreWithVision(envRate, { apiKey: secretKey });
  const okFetch = makeVisionFetch(secretResponseText);

  const r1 = await handlePostVisionAnalyze(
    makeReq({ memberId: 'owner', body: { imageBase64, prompt: secretPrompt, featureTag: 'homework_posture' }, env: envRate }),
    { store: rateStore, env: envRate, fetchImpl: okFetch, lookupImpl: publicLookup, nowImpl: () => now },
  );
  const r2 = await handlePostVisionAnalyze(
    makeReq({ memberId: 'owner', body: { imageBase64, prompt: secretPrompt, featureTag: 'homework_posture' }, env: envRate }),
    { store: rateStore, env: envRate, fetchImpl: okFetch, lookupImpl: publicLookup, nowImpl: () => now + 10_000 },
  );
  const r3 = await handlePostVisionAnalyze(
    makeReq({ memberId: 'owner', body: { imageBase64, prompt: secretPrompt, featureTag: 'homework_posture' }, env: envRate }),
    { store: rateStore, env: envRate, fetchImpl: okFetch, lookupImpl: publicLookup, nowImpl: () => now + 20_000 },
  );
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);
  assert.equal(r3.jsonBody.code, 'CAPABILITY_RATE_LIMITED');
  assert.equal(Number(r3.headers['Retry-After']), 40);

  // Check privacy-safe capabilityUsage attribution (zero raw image, prompt, apiKey, response)
  const rawDay = await rateStore.getCapabilityUsage(formatUtcDateKey(now));
  const serialized = JSON.stringify(rawDay);
  for (const forbidden of [imageBase64, secretPrompt, secretResponseText, secretKey]) {
    assert.equal(serialized.includes(forbidden), false, `Stored usage JSON leaked sensitive content: ${forbidden}`);
  }
  const usageSummary = await queryCapabilityUsage(rateStore, { days: 1, now });
  assert.equal(usageSummary.byCapability['vision.analyze'].calls, 2);
  assert.equal(usageSummary.byCapability['vision.analyze'].units, VALID_JPEG.length * 2);
  assert.equal(usageSummary.byCapability['vision.analyze'].estimatedCostCny, 0.004);
  assert.equal(usageSummary.byFeatureTag.homework_posture.calls, 2);
  assert.equal(usageSummary.byConsumer['member:owner'].calls, 2);

  // 2. dailyBudget soft-alert vs hard enforcement
  resetCapabilityGovernanceForTest();
  const envSoft = makeEnv({ HUB_CAPABILITY_RATE_LIMIT_PER_MIN: '100' });
  const budgetStore = await makeStoreWithVision(envSoft, { dailyBudget: 10 });

  await recordCapabilityUsage(budgetStore, {
    capability: 'vision.analyze',
    provider: 'vision_model',
    consumer: 'member:owner',
    calls: 1,
    estimatedCostCny: 8.5,
  }, { now });

  const warnRes = await handlePostVisionAnalyze(
    makeReq({ memberId: 'owner', body: { imageBase64, prompt: 'Check warning' }, env: envSoft }),
    { store: budgetStore, env: envSoft, fetchImpl: okFetch, lookupImpl: publicLookup, nowImpl: () => now + 100 },
  );
  assert.equal(warnRes.status, 200);
  assert.equal(warnRes.headers['X-Capability-Budget-Status'], 'warning');

  await recordCapabilityUsage(budgetStore, {
    capability: 'vision.analyze',
    provider: 'vision_model',
    consumer: 'member:owner',
    calls: 1,
    estimatedCostCny: 2.0,
  }, { now: now + 200 });

  const softExceeded = await handlePostVisionAnalyze(
    makeReq({ memberId: 'owner', body: { imageBase64, prompt: 'Soft exceeded' }, env: envSoft }),
    { store: budgetStore, env: envSoft, fetchImpl: okFetch, lookupImpl: publicLookup, nowImpl: () => now + 300 },
  );
  assert.equal(softExceeded.status, 200);
  assert.equal(softExceeded.headers['X-Capability-Budget-Status'], 'exceeded');

  const envHard = makeEnv({ HUB_CAPABILITY_RATE_LIMIT_PER_MIN: '100', HUB_CAPABILITY_BUDGET_ENFORCE: '1' });
  const hardBlocked = await handlePostVisionAnalyze(
    makeReq({ memberId: 'owner', body: { imageBase64, prompt: 'Hard blocked' }, env: envHard }),
    { store: budgetStore, env: envHard, fetchImpl: okFetch, lookupImpl: publicLookup, nowImpl: () => now + 400 },
  );
  assert.equal(hardBlocked.status, 429);
  assert.equal(hardBlocked.jsonBody.code, 'CAPABILITY_BUDGET_EXCEEDED');
  assert.equal(hardBlocked.headers['X-Capability-Budget-Status'], 'exceeded');
  resetCapabilityGovernanceForTest();
});
