import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import test from 'node:test';

import { parseHubErrorResponse, classifySpeechError, formatTurnError, syncDiagnosticsLastError } from '../src/speechErrors.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { buildGatewayBundle, GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

function connectMockDevice({ port, deviceId = 'stackchan-err-01' }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);

    const parseFrames = () => {
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0] & 0x0f;
        let len = recvBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (recvBuf.length < 4) return;
          len = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (recvBuf.length < 10) return;
          len = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (recvBuf.length < offset + len) return;
        const payload = recvBuf.subarray(offset, offset + len);
        recvBuf = recvBuf.subarray(offset + len);
        if (opcode === 0x1) {
          const parsed = JSON.parse(payload.toString('utf8'));
          textMessages.push(parsed);
          emitter.emit('json', parsed);
        }
      }
    };

    socket.on('connect', () => {
      socket.write([
        `GET /ws?deviceId=${encodeURIComponent(deviceId)} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
      ].join('\r\n') + '\r\n\r\n');
    });

    socket.on('data', (chunk) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const idx = recvBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        upgraded = true;
        recvBuf = recvBuf.subarray(idx + 4);
        resolve({
          textMessages,
          sendJson(obj) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
          },
          sendBinary(buf) {
            socket.write(encodeWsFrame(0x2, buf, { masked: true }));
          },
          waitForJson(predicate, timeoutMs = 3000) {
            const existing = textMessages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                emitter.off('json', onMsg);
                rej(new Error('Timed out waiting for JSON message'));
              }, timeoutMs);
              const onMsg = (msg) => {
                if (predicate(msg)) {
                  clearTimeout(timer);
                  emitter.off('json', onMsg);
                  res(msg);
                }
              };
              emitter.on('json', onMsg);
            });
          },
          close() {
            if (!socket.destroyed) {
              socket.write(encodeWsFrame(0x8, Buffer.alloc(0), { masked: true }));
              socket.end();
            }
          },
        });
        parseFrames();
      } else {
        parseFrames();
      }
    });

    socket.on('error', reject);
  });
}

test('parseHubErrorResponse parses structured Hub JSON and sanitizes non-JSON bodies', () => {
  const jsonErr = parseHubErrorResponse(
    502,
    JSON.stringify({
      ok: false,
      code: 'SPEECH_UPSTREAM_ERROR',
      provider: 'azure',
      upstreamStatus: 401,
      error: 'Invalid subscription key',
      hint: 'Update key in Vault',
    }),
    { defaultProvider: 'azure', operation: 'Hub Speech TTS' },
  );
  assert.ok(jsonErr instanceof Error);
  assert.equal(jsonErr.status, 502);
  assert.equal(jsonErr.upstreamStatus, 401);
  assert.equal(jsonErr.code, 'SPEECH_UPSTREAM_ERROR');
  assert.equal(jsonErr.provider, 'azure');
  assert.equal(jsonErr.hint, 'Update key in Vault');
  assert.equal(jsonErr.operation, 'Hub Speech TTS');
  assert.match(jsonErr.message, /Hub Speech TTS failed \(502\)/);

  const rawErr = parseHubErrorResponse(500, `<html>\n\t${'X'.repeat(400)}</html>`, { operation: 'Hub Speech STT' });
  assert.equal(rawErr.status, 500);
  assert.equal(rawErr.upstreamStatus, null);
  assert.equal(rawErr.code, '');
  assert.ok(rawErr.message.length < 300);
  assert.ok(!rawErr.message.includes('\n'));
});

test('classifySpeechError maps all speech failure categories to <=48-char actionable Chinese messages', () => {
  const cases = [
    {
      name: 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED',
      err: { status: 403, code: 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED', provider: 'volcengine', message: 'Host is not authorized' },
      opts: { stage: 'token', provider: 'volcengine' },
      expectUser: /宿主机未授权直连火山语音/,
      expectSummary: /^\[TOKEN:volcengine 403\/SPEECH_TOKEN_HOST_NOT_AUTHORIZED\]/,
    },
    {
      name: 'Hub host auth 401',
      err: { status: 401, code: 'UNAUTHORIZED', provider: 'azure', message: 'Hub Speech token failed (401): Unauthorized' },
      opts: { stage: 'stt', provider: 'azure' },
      expectUser: /网关 Hub 鉴权失败\(401\)/,
      expectSummary: /^\[STT:azure 401\]/,
    },
    {
      name: 'Azure upstream 401',
      err: { status: 502, upstreamStatus: 401, code: 'SPEECH_UPSTREAM_ERROR', provider: 'azure', message: 'Azure returned 401' },
      opts: { stage: 'tts', provider: 'azure' },
      expectUser: /Azure 语音密钥无效\(401\)/,
      expectSummary: /^\[TTS:azure 401\]/,
    },
    {
      name: 'Azure message status 403',
      err: new Error('Azure Speech returned status 403'),
      opts: { stage: 'stt', provider: 'azure' },
      expectUser: /Azure 语音密钥无效\(403\)/,
      expectSummary: /^\[STT:azure\]/,
    },
    {
      name: 'Volcengine 45000030 not granted',
      err: { code: '45000030', provider: 'volcengine', message: 'resource not granted' },
      opts: { stage: 'stt', provider: 'volcengine' },
      expectUser: /火山语音资源未开通\(45000030\)/,
      expectSummary: /^\[STT:volcengine 45000030\]/,
    },
    {
      name: 'Volcengine session param error',
      err: { code: 'invalid_value', provider: 'volcengine', message: 'noise_suppression is not enabled' },
      opts: { stage: 'stt', provider: 'volcengine' },
      expectUser: /火山实时识别参数被拒\(invalid_value\)/,
      expectSummary: /^\[STT:volcengine invalid_value\]/,
    },
    {
      name: 'SPEECH_NOT_CONFIGURED',
      err: { status: 503, code: 'SPEECH_NOT_CONFIGURED', provider: 'azure', message: 'Azure speech not configured' },
      opts: { stage: 'stt', provider: 'azure' },
      expectUser: /Azure 语音尚未配置或未通过验真/,
      expectSummary: /^\[STT:azure 503\/SPEECH_NOT_CONFIGURED\]/,
    },
    {
      name: 'VAULT_SECRET_MISSING',
      err: { status: 503, code: 'VAULT_SECRET_MISSING', message: 'Vault encryption secret missing' },
      opts: { stage: 'stt' },
      expectUser: /云端能力密钥库不可用\(VAULT_SECRET_MISSING\)/,
      expectSummary: /^\[STT:speech 503\/VAULT_SECRET_MISSING\]/,
    },
    {
      name: 'UNSUPPORTED_OPERATION',
      err: { status: 400, code: 'UNSUPPORTED_OPERATION', provider: 'volcengine', message: 'Flash ASR removed' },
      opts: { stage: 'stt', provider: 'volcengine' },
      expectUser: /火山语音不支持当前语音模式/,
      expectSummary: /^\[STT:volcengine 400\/UNSUPPORTED_OPERATION\]/,
    },
    {
      name: 'Timeout AbortError',
      err: Object.assign(new Error('Request timed out after 15000ms'), { name: 'AbortError' }),
      opts: { stage: 'stt', provider: 'azure' },
      expectUser: /Azure 语音服务超时/,
      expectSummary: /^\[STT:azure\]/,
    },
    {
      name: 'ffmpeg decode error',
      err: new Error('decode_failed: ffmpeg exited with code 1'),
      opts: { stage: 'stt' },
      expectUser: /本地音频解码失败，请检查网关 ffmpeg/,
      expectSummary: /^\[STT:speech\]/,
    },
    {
      name: 'Network ECONNREFUSED',
      err: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
      opts: { stage: 'stt', provider: 'volcengine' },
      expectUser: /无法连接火山语音服务/,
      expectSummary: /^\[STT:volcengine ECONNREFUSED\]/,
    },
    {
      name: 'Fallback with concrete status',
      err: { status: 500, provider: 'azure', message: 'Internal Server Error' },
      opts: { stage: 'stt', provider: 'azure' },
      expectUser: /语音识别失败\(Azure 500\)/,
      expectSummary: /^\[STT:azure 500\]/,
    },
  ];

  for (const tc of cases) {
    const out = classifySpeechError(tc.err, tc.opts);
    assert.match(out.userMessage, tc.expectUser, `${tc.name}: got "${out.userMessage}"`);
    assert.ok(out.userMessage.length <= 48, `${tc.name}: userMessage > 48 chars (${out.userMessage.length}): ${out.userMessage}`);
    assert.match(out.summary, tc.expectSummary, `${tc.name}: got "${out.summary}"`);
    assert.ok(out.at);
    assert.ok(out.hint);
  }
});

test('formatTurnError formats offline host, 404, 401, timeout, and 503 with <=48-char actionable Chinese messages', () => {
  const cases = [
    [Object.assign(new Error('Target host is offline'), { status: 503, code: 'HOST_OFFLINE' }), { hostId: 'home-pc' }, /宿主机.*离线/],
    [Object.assign(new Error('Session not found'), { status: 404 }), { sessionId: 's_missing' }, /会话不存在\(404\)/],
    [Object.assign(new Error('Unauthorized'), { status: 401 }), {}, /鉴权失败\(401\)/],
    [Object.assign(new Error('Hub request timed out'), { name: 'AbortError' }), {}, /助手响应超时/],
    [Object.assign(new Error('Bad Gateway'), { status: 502 }), {}, /云端 Hub 暂时不可用\(502\)/],
  ];
  for (const [err, ctx, pattern] of cases) {
    const res = formatTurnError(err, ctx);
    assert.equal(res.stage, 'turn');
    assert.equal(res.provider, 'hub');
    assert.match(res.userMessage, pattern);
    assert.ok(res.userMessage.length <= 48, `userMessage > 48 chars: ${res.userMessage}`);
    assert.match(res.summary, /^\[TURN:hub /);
    assert.ok(res.at);
  }
});

test('gateway Volcengine Realtime failure skips REST STT fallback, updates Stage, speaks Chinese error, and preserves primary STT error when apology TTS fails with 401', async () => {
  let restSttCalls = 0;
  let ttsCalls = 0;
  let shouldFailTts = true;
  let nextFinishResult = {
    ok: false,
    text: '',
    provider: 'volcengine',
    reason: 'resource not granted',
    error: 'resource not granted',
    errorCode: '45000030',
    code: '45000030',
    upstreamStatus: 403,
  };

  const fakeAsrManager = {
    isAvailable: () => true,
    resolveBackend: () => 'volcengine',
    startSession() {
      return {
        backend: 'volcengine',
        pushChunk() {},
        async flush() {},
        abort() {},
        async finish() { return nextFinishResult; },
      };
    },
  };

  const speechProvider = {
    configured: true,
    getProvider: () => 'volcengine',
    getAsrProvider: () => 'volcengine',
    getTtsProvider: () => 'azure',
    async transcribe() {
      restSttCalls += 1;
      throw new Error('REST Flash STT must never be called for Volcengine Realtime');
    },
    async synthesize() {
      ttsCalls += 1;
      if (shouldFailTts) {
        const err = new Error('Hub Speech TTS failed (502) [SPEECH_UPSTREAM_ERROR]: Azure returned 401');
        err.status = 502;
        err.upstreamStatus = 401;
        err.code = 'SPEECH_UPSTREAM_ERROR';
        err.provider = 'azure';
        throw err;
      }
      return { audio: Buffer.from('FAKE_AUDIO'), contentType: 'audio/ogg' };
    },
  };

  const gw = createStackChanGateway({
    port: 0,
    lanPresenceProbe: false,
    downlinkPacing: false,
    speechProvider,
    streamingAsrManager: fakeAsrManager,
    audioCodec: {
      async decodeOpusToPcm16(chunks) { return Buffer.concat(chunks); },
      async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; },
    },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });

  const addr = await gw.start();
  const dev = await connectMockDevice({ port: addr.port });
  try {
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
    await dev.waitForJson((m) => m.type === 'hello');

    // 1. Trigger Volcengine 45000030 failure while apology TTS ALSO fails with Azure 401
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x22));
    dev.sendJson({ type: 'listen', state: 'stop' });

    const spokenSentence = await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start');
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

    assert.equal(restSttCalls, 0, 'Volcengine Realtime failure must NEVER fall back to REST /api/speech/stt');
    assert.equal(ttsCalls, 1);
    assert.match(spokenSentence.text, /火山语音资源未开通\(45000030\)/);

    const status = gw.getStatus();
    assert.equal(status.telemetry.sttErrors, 1);
    assert.equal(status.telemetry.ttsErrors, 1, 'telemetry.ttsErrors must increment even with preservePrimaryError:true');
    assert.ok(status.lastDiagnostics.lastSttError, 'lastSttError must be populated');
    assert.equal(status.lastDiagnostics.lastSttError.code, '45000030');
    assert.match(status.lastDiagnostics.lastSttError.userMessage, /45000030/);
    assert.ok(status.lastDiagnostics.lastTtsError, 'lastTtsError must separately capture apology TTS 401');
    assert.equal(status.lastDiagnostics.lastTtsError.upstreamStatus, 401);
    assert.match(status.lastDiagnostics.lastError, /45000030/, 'primary STT error must NOT be clobbered by apology TTS error');

    const stageState = gw.getStageState();
    assert.equal(stageState.subtitle.author, '语音识别异常');
    assert.match(stageState.subtitle.text, /火山语音资源未开通\(45000030\)/);

    // 2. Genuine empty silence on Volcengine must NOT call REST STT or record an error
    nextFinishResult = { ok: false, text: '', provider: 'volcengine-ws', reason: 'empty' };
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x00));
    dev.sendJson({ type: 'listen', state: 'stop' });
    await dev.waitForJson((m) => m.type === 'stt' && m.text === '');
    assert.equal(restSttCalls, 0);
    assert.equal(gw.getStatus().telemetry.sttErrors, 1);

    // 3. Subsequent successful STT + TTS clears lastSttError and lastTtsError
    shouldFailTts = false;
    nextFinishResult = { ok: true, text: '你好', provider: 'volcengine-ws', model: 'seed-asr-realtime-2.0' };
    gw.setPipelineMode('echo');
    dev.textMessages.length = 0;
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x11));
    dev.sendJson({ type: 'listen', state: 'stop' });
    await dev.waitForJson((m) => m.type === 'stt' && m.text === '你好');
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
    const cleared = gw.getStatus();
    assert.equal(cleared.lastDiagnostics.lastSttError, null);
    assert.equal(cleared.lastDiagnostics.lastTtsError, null);
    assert.equal(cleared.lastDiagnostics.lastError, '', 'lastError must clear once all active speech errors recover');
  } finally {
    dev.close();
    await gw.stop();
  }
});

test('gateway Azure streaming auth failure skips REST STT roundtrip, and hubDeviceSync forwards structured error fields + logs non-2xx snippet', async () => {
  let restSttCalls = 0;
  const fakeAzureAsr = {
    isAvailable: () => true,
    resolveBackend: () => 'azure',
    startSession() {
      return {
        backend: 'azure',
        pushChunk() {},
        async flush() {},
        abort() {},
        async finish() {
          return {
            ok: false,
            text: '',
            provider: 'azure',
            reason: 'Azure Speech rejected key',
            error: 'Azure Speech rejected key',
            status: 502,
            upstreamStatus: 401,
            code: 'SPEECH_UPSTREAM_ERROR',
          };
        },
      };
    },
  };

  const gw = createStackChanGateway({
    port: 0,
    lanPresenceProbe: false,
    downlinkPacing: false,
    speechProvider: {
      configured: true,
      getProvider: () => 'azure',
      getAsrProvider: () => 'azure',
      getTtsProvider: () => 'azure',
      async transcribe() { restSttCalls += 1; return { text: 'should not run' }; },
      async synthesize() { return { audio: Buffer.from('FAKE'), contentType: 'audio/ogg' }; },
    },
    streamingAsrManager: fakeAzureAsr,
    audioCodec: {
      async decodeOpusToPcm16(chunks) { return Buffer.concat(chunks); },
      async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; },
    },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });

  const addr = await gw.start();
  const dev = await connectMockDevice({ port: addr.port, deviceId: 'stackchan-az-01' });
  try {
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
    await dev.waitForJson((m) => m.type === 'hello');
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x22));
    dev.sendJson({ type: 'listen', state: 'stop' });
    const spoken = await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start');
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

    assert.equal(restSttCalls, 0, 'Azure 401 streaming failure must NOT waste a REST STT roundtrip');
    assert.match(spoken.text, /Azure 语音密钥无效\(401\)/);

    // Verify hubDeviceSync forwards lastSttError/lastTtsError/lastTurnError and logs non-2xx snippet
    const posted = [];
    const warnings = [];
    let failHeartbeat = false;
    const sync = createHubDeviceSync({
      hubUrl: 'https://hub.example.test',
      hostToken: 'tok-123',
      deviceId: 'stackchan-az-01',
      gateway: gw,
      logger: { warn: (m) => warnings.push(m) },
      fetchImpl: async (_url, init) => {
        posted.push(JSON.parse(init.body));
        if (failHeartbeat) {
          return {
            ok: false,
            status: 401,
            async text() { return '{"ok":false,"error":"Invalid host token for stackchan-az-01"}'; },
          };
        }
        return { ok: true, status: 200, async json() { return { ok: true, commands: [] }; } };
      },
    });

    await sync.beat();
    assert.equal(posted.length, 1);
    const ld = posted[0].diagnostics.lastDiagnostics;
    assert.ok(ld.lastSttError);
    assert.equal(ld.lastSttError.upstreamStatus, 401);
    assert.equal(ld.lastTtsError, null);
    assert.equal(ld.lastTurnError, null);

    failHeartbeat = true;
    const rej = await sync.beat();
    assert.equal(rej.ok, false);
    assert.equal(rej.status, 401);
    assert.ok(warnings.some((w) => w.includes('HTTP 401') && w.includes('Invalid host token')));
  } finally {
    dev.close();
    await gw.stop();
  }
});

test('gateway Agent turn error populates lastTurnError, updates Stage subtitle, speaks actionable Chinese error, and preserves lastTurnError if apology TTS fails', async () => {
  const gw = createStackChanGateway({
    port: 0,
    lanPresenceProbe: false,
    downlinkPacing: false,
    defaultSessionId: 's_missing_404',
    speechProvider: {
      configured: true,
      getProvider: () => 'azure',
      getAsrProvider: () => 'azure',
      getTtsProvider: () => 'azure',
      async synthesize() {
        const err = new Error('Hub Speech TTS failed (502) [SPEECH_UPSTREAM_ERROR]: Azure returned 401');
        err.status = 502;
        err.upstreamStatus = 401;
        err.code = 'SPEECH_UPSTREAM_ERROR';
        err.provider = 'azure';
        throw err;
      },
    },
    hubClient: {
      async sendTurn() {
        const err = new Error('Hub API POST /api/sessions/s_missing_404/turns failed (404): Session not found');
        err.status = 404;
        err.code = 'SESSION_NOT_FOUND';
        throw err;
      },
    },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });

  const addr = await gw.start();
  const dev = await connectMockDevice({ port: addr.port, deviceId: 'stackchan-turn-01' });
  try {
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
    await dev.waitForJson((m) => m.type === 'hello');
    dev.sendJson({ type: 'listen', state: 'stop', text: '帮我查一下状态' });

    const spoken = await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start');
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

    assert.match(spoken.text, /会话不存在\(404\)/);
    const st = gw.getStatus();
    assert.ok(st.lastDiagnostics.lastTurnError);
    assert.equal(st.lastDiagnostics.lastTurnError.status, 404);
    assert.equal(st.lastDiagnostics.lastTurnError.sessionId, 's_missing_404');
    assert.match(st.lastDiagnostics.lastError, /\[TURN:hub 404\]/, 'primary turn error must not be clobbered by apology TTS error');
    assert.ok(st.lastDiagnostics.lastTtsError);
    assert.equal(st.lastDiagnostics.lastTtsError.upstreamStatus, 401);
    assert.equal(st.telemetry.ttsErrors, 1);
    assert.equal(gw.getStageState().subtitle.author, '对话异常');
  } finally {
    dev.close();
    await gw.stop();
  }
});

test('syncDiagnosticsLastError and gateway clear stale lastError after recovery while preserving remaining active errors', async () => {
  // Unit check of priority recomputation: STT > Turn > TTS > ''
  const d = {
    lastSttError: { summary: '[STT:volcengine 45000030] denied' },
    lastTurnError: { summary: '[TURN:hub 503] offline' },
    lastTtsError: { summary: '[TTS:azure 401] bad key' },
    lastError: '[STT:volcengine 45000030] denied',
  };
  d.lastSttError = null;
  assert.equal(syncDiagnosticsLastError(d), '[TURN:hub 503] offline');
  assert.equal(d.lastError, '[TURN:hub 503] offline');
  d.lastTurnError = null;
  assert.equal(syncDiagnosticsLastError(d), '[TTS:azure 401] bad key');
  assert.equal(d.lastError, '[TTS:azure 401] bad key');
  d.lastTtsError = null;
  assert.equal(syncDiagnosticsLastError(d), '');
  assert.equal(d.lastError, '');

  // End-to-end gateway recovery sequence across STT, Turn, and TTS
  let sttOutcome = 'fail';
  let turnOutcome = 'fail';
  let ttsOutcome = 'fail';

  const fakeAsrManager = {
    isAvailable: () => true,
    resolveBackend: () => 'volcengine',
    startSession() {
      return {
        backend: 'volcengine',
        pushChunk() {},
        async flush() {},
        abort() {},
        async finish() {
          if (sttOutcome === 'fail') {
            return { ok: false, text: '', provider: 'volcengine', reason: 'resource not granted', error: 'resource not granted', errorCode: '45000030', code: '45000030', upstreamStatus: 403 };
          }
          return { ok: true, text: '检查状态', provider: 'volcengine-ws', model: 'seed-asr-realtime-2.0' };
        },
      };
    },
  };

  const gw = createStackChanGateway({
    port: 0,
    lanPresenceProbe: false,
    downlinkPacing: false,
    defaultSessionId: 's_recover_1',
    speechProvider: {
      configured: true,
      getProvider: () => 'azure',
      getAsrProvider: () => 'volcengine',
      getTtsProvider: () => 'azure',
      async synthesize() {
        if (ttsOutcome === 'fail') {
          const err = new Error('Hub Speech TTS failed (502) [SPEECH_UPSTREAM_ERROR]: Azure returned 401');
          err.status = 502;
          err.upstreamStatus = 401;
          err.code = 'SPEECH_UPSTREAM_ERROR';
          err.provider = 'azure';
          throw err;
        }
        return { audio: Buffer.from('FAKE_AUDIO'), contentType: 'audio/ogg' };
      },
    },
    hubClient: {
      async sendTurn() {
        if (turnOutcome === 'fail') {
          const err = new Error('Target host is offline');
          err.status = 503;
          err.code = 'HOST_OFFLINE';
          throw err;
        }
        return { turnId: 't_ok_1' };
      },
      async waitForTurnReply() {
        return { status: 'completed', content: '全部服务已恢复正常。' };
      },
    },
    streamingAsrManager: fakeAsrManager,
    audioCodec: {
      async decodeOpusToPcm16(chunks) { return Buffer.concat(chunks); },
      async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; },
    },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });

  const addr = await gw.start();
  const dev = await connectMockDevice({ port: addr.port, deviceId: 'stackchan-rec-01' });
  const runUtterance = async () => {
    dev.textMessages.length = 0;
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x11));
    dev.sendJson({ type: 'listen', state: 'stop' });
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  };
  try {
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1 } });
    await dev.waitForJson((m) => m.type === 'hello');

    // Step 1: STT fails (45000030) + apology TTS fails (401)
    await runUtterance();
    let diag = gw.getStatus().lastDiagnostics;
    assert.ok(diag.lastSttError);
    assert.ok(diag.lastTtsError);
    assert.match(diag.lastError, /45000030/);

    // Step 2: STT succeeds + Turn succeeds, while TTS STILL fails (401)
    // -> lastSttError & lastTurnError clear, lastError MUST fall back to remaining active TTS 401 (not stale 45000030!)
    sttOutcome = 'ok';
    turnOutcome = 'ok';
    ttsOutcome = 'fail';
    await runUtterance();
    diag = gw.getStatus().lastDiagnostics;
    assert.equal(diag.lastSttError, null);
    assert.equal(diag.lastTurnError, null);
    assert.ok(diag.lastTtsError);
    assert.match(diag.lastError, /^\[TTS:azure 401\]/, 'lastError must reflect remaining active TTS error after STT clears');

    // Step 3: Turn fails (503) + apology TTS succeeds -> lastTtsError clears, lastError preserves Turn 503
    turnOutcome = 'fail';
    ttsOutcome = 'ok';
    await runUtterance();
    diag = gw.getStatus().lastDiagnostics;
    assert.equal(diag.lastSttError, null);
    assert.ok(diag.lastTurnError);
    assert.equal(diag.lastTtsError, null);
    assert.match(diag.lastError, /^\[TURN:hub 503\]/, 'successful apology TTS must not wipe active turn error');

    // Step 4: Full recovery (STT + Turn + TTS all succeed) -> ALL error fields including lastError are cleared!
    turnOutcome = 'ok';
    ttsOutcome = 'ok';
    await runUtterance();
    diag = gw.getStatus().lastDiagnostics;
    assert.equal(diag.lastSttError, null);
    assert.equal(diag.lastTurnError, null);
    assert.equal(diag.lastTtsError, null);
    assert.equal(diag.lastError, '', 'lastError must be empty string after full STT + Turn + TTS recovery');
  } finally {
    dev.close();
    await gw.stop();
  }
});

test('build-release.mjs bundles src/speechErrors.mjs and src/gatewayAsrTurn.mjs cleanly', () => {
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/speechErrors.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/gatewayAsrTurn.mjs'));
  const bundle = buildGatewayBundle();
  assert.equal(bundle.sha256.length, 64);
  assert.ok(bundle.bytes > 0);
});
