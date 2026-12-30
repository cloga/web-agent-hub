import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, after } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSessionRouter } from '../src/sessionRouter.mjs';
import { extractSpokenSentences } from '../src/spokenFilter.mjs';
import {
  HUB_SPEECH_PROVIDERS,
  parseSpeechVoiceCommand,
  wrapPcm16AsWav,
  escapeSsml,
  buildAzureSsml,
  createAzureSpeechProvider,
  createHubSpeechProvider,
  createSpeechProvider,
} from '../src/speech.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = path.join(__dirname, `.tmp-speech-hub-${process.pid}`);

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeJsonResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    async text() {
      return text;
    },
    async json() {
      return typeof body === 'string' ? JSON.parse(body) : body;
    },
    async arrayBuffer() {
      const buf = Buffer.from(text, 'utf8');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function makeBinaryResponse(status, buffer, contentType = 'audio/mpeg', extraHeaders = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': contentType, ...extraHeaders }),
    async text() {
      return buf.toString('utf8');
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

describe('SessionRouter', () => {
  it('handles unbound state and default session initialization', () => {
    const unbound = createSessionRouter();
    assert.equal(unbound.getActiveSession().sessionId, '');
    const res = unbound.resolveSession();
    assert.equal(res.ok, false);
    assert.match(res.error, /No active session bound/);

    const withDefault = createSessionRouter({ defaultSessionId: 's_default_1' });
    assert.equal(withDefault.getActiveSession().sessionId, 's_default_1');
    assert.equal(withDefault.getActiveSession().alias, 'default');
    assert.deepEqual(withDefault.resolveSession(), {
      ok: true,
      sessionId: 's_default_1',
      source: 'active',
    });
  });

  it('supports dynamic bindSession, alias resolution, and non-mutating override resolution', () => {
    const router = createSessionRouter({
      defaultSessionId: 's_home',
      aliases: { Chief: 's_chief_01' },
    });

    const bound = router.bindSession('s_work_42', { alias: 'work', reason: 'mcp' });
    assert.equal(bound.ok, true);
    assert.equal(bound.sessionId, 's_work_42');
    assert.equal(bound.alias, 'work');
    assert.equal(bound.previousSessionId, 's_home');
    assert.equal(bound.reason, 'mcp');

    // Per-call override resolves alias without mutating active session
    const overrideAlias = router.resolveSession('CHIEF');
    assert.deepEqual(overrideAlias, { ok: true, sessionId: 's_chief_01', source: 'override' });
    assert.equal(router.getActiveSession().sessionId, 's_work_42');

    // Per-call override with explicit sessionId
    const overrideId = router.resolveSession('s_temp_99');
    assert.deepEqual(overrideId, { ok: true, sessionId: 's_temp_99', source: 'override' });
    assert.equal(router.getActiveSession().sessionId, 's_work_42');

    // Bind by alias (case-insensitive)
    const boundChief = router.bindSession('chief', { reason: 'voice' });
    assert.equal(boundChief.ok, true);
    assert.equal(boundChief.sessionId, 's_chief_01');
    assert.equal(boundChief.alias, 'chief');
    assert.equal(boundChief.previousSessionId, 's_work_42');
  });

  it('persists and reloads stateFile round-trip and ignores corrupt state files', () => {
    const stateFile = path.join(tmpRoot, 'router-state.json');
    const r1 = createSessionRouter({ defaultSessionId: 's_init', stateFile });
    assert.equal(r1.setAlias('chief', 's_chief_88').ok, true);
    assert.equal(r1.bindSession('s_active_77', { alias: 'lab' }).ok, true);

    const r2 = createSessionRouter({ defaultSessionId: 's_init', stateFile });
    const active = r2.getActiveSession();
    assert.equal(active.sessionId, 's_active_77');
    assert.equal(active.alias, 'lab');
    assert.equal(active.aliases.chief, 's_chief_88');
    assert.equal(active.aliases.lab, 's_active_77');

    // Corrupt state file is ignored gracefully
    const corruptFile = path.join(tmpRoot, 'corrupt-state.json');
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(corruptFile, '{not-valid-json', 'utf8');
    const r3 = createSessionRouter({ defaultSessionId: 's_fallback', stateFile: corruptFile });
    assert.equal(r3.getActiveSession().sessionId, 's_fallback');
  });

  it('normalizes and persists computeBinding reasoningEffort="none"', () => {
    const stateFile = path.join(tmpRoot, 'router-compute-none.json');
    const r1 = createSessionRouter({ defaultSessionId: 's_init', stateFile });
    const bound = r1.bindCompute({
      hostId: 'work-dsh',
      sessionId: 's_none_1',
      model: 'gpt-5',
      reasoningEffort: 'NONE',
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.computeBinding.reasoningEffort, 'none');

    const r2 = createSessionRouter({ defaultSessionId: 's_init', stateFile });
    assert.equal(r2.getComputeBinding().reasoningEffort, 'none');

    const invalid = r2.bindCompute({
      hostId: 'work-dsh',
      sessionId: 's_none_1',
      model: 'gpt-5',
      reasoningEffort: 'turbo',
    });
    assert.equal(invalid.computeBinding.reasoningEffort, '');
  });

  it('rejects invalid sessionIds cleanly without throwing', () => {
    const router = createSessionRouter();
    assert.equal(router.bindSession('').ok, false);
    assert.equal(router.bindSession('bad session with spaces').ok, false);
    assert.equal(router.bindSession('../etc/passwd').ok, false);
    assert.equal(router.bindSession('a'.repeat(129)).ok, false);
    assert.equal(router.setAlias('work', 'invalid/id').ok, false);
    assert.equal(router.resolveSession('bad/id').ok, false);
  });

  it('parses Chinese and English voice switch commands accurately', () => {
    const router = createSessionRouter({ aliases: { chief: 's_chief', dev: 's_dev' } });

    assert.deepEqual(router.parseVoiceCommand('切换到会话 s_abc123。'), {
      matched: true,
      target: 's_abc123',
    });
    assert.deepEqual(router.parseVoiceCommand('切到会话 s_abc123'), {
      matched: true,
      target: 's_abc123',
    });
    assert.deepEqual(router.parseVoiceCommand('绑定会话 s_abc123'), {
      matched: true,
      target: 's_abc123',
    });
    assert.deepEqual(router.parseVoiceCommand('switch session to s_abc123!'), {
      matched: true,
      target: 's_abc123',
    });
    assert.deepEqual(router.parseVoiceCommand('切换到总管'), {
      matched: true,
      target: 'chief',
    });
    assert.deepEqual(router.parseVoiceCommand('切到 chief'), {
      matched: true,
      target: 'chief',
    });
    assert.deepEqual(router.parseVoiceCommand('switch to chief'), {
      matched: true,
      target: 'chief',
    });
    assert.deepEqual(router.parseVoiceCommand('切换到默认会话'), {
      matched: true,
      target: 'default',
    });
    assert.deepEqual(router.parseVoiceCommand('switch to default'), {
      matched: true,
      target: 'default',
    });
    assert.deepEqual(router.parseVoiceCommand('今天天气怎么样？'), {
      matched: false,
    });
    assert.deepEqual(router.parseVoiceCommand('切换到深色模式'), {
      matched: false,
    });
  });

  it('rejects dot-segment path traversal session IDs and prototype alias keys', () => {
    const router = createSessionRouter();
    assert.equal(router.bindSession('.').ok, false);
    assert.equal(router.bindSession('..').ok, false);
    assert.equal(router.resolveSession('..').ok, false);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      assert.equal(router.setAlias(key, 's_safe_1').ok, false);
    }
    assert.deepEqual(router.getActiveSession().aliases, {});
  });
});

describe('spokenFilter.extractSpokenSentences', () => {
  it('strips fenced code blocks, URLs, file paths, and markdown syntax', () => {
    const winPath = ['C:', 'work', 'repo', 'src', 'index.mjs'].join('\\');
    const md = [
      '## 构建完成',
      '',
      '已更新 `sessionRouter` 并推送到 [GitHub PR](https://github.com/cloga/web-agent-hub/pull/878)。',
      `查看 https://example.com/logs/123 或路径 ${winPath}。`,
      '',
      '```js',
      'const secret = "do not read aloud";',
      'console.log(secret);',
      '```',
      '',
      '| Item | Status |',
      '| --- | --- |',
      '| Tests | **Passed** |',
    ].join('\n');

    const res = extractSpokenSentences(md);
    assert.equal(res.hadCodeBlocks, true);
    assert.doesNotMatch(res.text, /```/);
    assert.doesNotMatch(res.text, /do not read aloud/);
    assert.doesNotMatch(res.text, /https?:\/\//);
    assert.equal(res.text.includes(winPath), false);
    assert.match(res.text, /构建完成/);
    assert.match(res.text, /sessionRouter/);
    assert.match(res.text, /GitHub PR/);
    assert.match(res.text, /详细内容请在网页端查看。/);
  });

  it('splits Chinese and English sentences and enforces maxSentences and maxChars with hint', () => {
    const md = 'First sentence. Second sentence! 第三句在这里。第四句也在这里？Fifth sentence.';
    const byCount = extractSpokenSentences(md, { maxSentences: 2, maxChars: 400 });
    assert.equal(byCount.truncated, true);
    assert.equal(byCount.sentences.length, 3); // 2 sentences + detail hint
    assert.equal(byCount.sentences[0], 'First sentence.');
    assert.equal(byCount.sentences[1], 'Second sentence!');
    assert.equal(byCount.sentences[2], '详细内容请在网页端查看。');

    const byChars = extractSpokenSentences('这是一段非常长的回复内容用来测试字符截断逻辑是否正常工作。下一句不应该出现。', {
      maxChars: 30,
      maxSentences: 5,
    });
    assert.equal(byChars.truncated, true);
    assert.ok(byChars.text.length <= 30);
    assert.match(byChars.text, /详细内容请在网页端查看。/);
  });

  it('returns detail hint when reply consists solely of a code block', () => {
    const res = extractSpokenSentences('```bash\nnpm test\n```');
    assert.equal(res.hadCodeBlocks, true);
    assert.equal(res.text, '详细内容请在网页端查看。');
  });
});

describe('speech.mjs', () => {
  it('wraps PCM16 buffer with a valid 44-byte RIFF/WAVE header', () => {
    const pcm = Buffer.alloc(640, 0x11);
    const wav = wrapPcm16AsWav(pcm, { sampleRate: 16000, channels: 1, bitsPerSample: 16 });
    assert.equal(wav.length, 44 + 640);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(4), 36 + 640);
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
    assert.equal(wav.readUInt32LE(16), 16);
    assert.equal(wav.readUInt16LE(20), 1);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt32LE(28), 32000);
    assert.equal(wav.readUInt16LE(32), 2);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(wav.toString('ascii', 36, 40), 'data');
    assert.equal(wav.readUInt32LE(40), 640);
  });

  it('escapes XML entities and builds valid Azure SSML with optional style and rate', () => {
    assert.equal(escapeSsml(`a & b < c > "d" 'e'`), 'a &amp; b &lt; c &gt; &quot;d&quot; &apos;e&apos;');

    const ssml = buildAzureSsml('Hi <world> & friends', {
      voice: 'zh-CN-XiaoxiaoNeural',
      lang: 'zh-CN',
      style: 'cheerful',
      rate: '+10%',
    });
    assert.match(ssml, /^<speak version="1\.0"[^>]+xml:lang="zh-CN">/);
    assert.match(ssml, /<voice name="zh-CN-XiaoxiaoNeural">/);
    assert.match(ssml, /<mstts:express-as style="cheerful">/);
    assert.match(ssml, /<prosody rate="\+10%">Hi &lt;world&gt; &amp; friends<\/prosody>/);
  });

  it('sends correct Azure STT and TTS requests and handles unconfigured/non-2xx errors', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.includes('.stt.speech.microsoft.com')) {
        return makeJsonResponse(200, {
          RecognitionStatus: 'Success',
          DisplayText: '切换到总管',
          NBest: [{ Display: '切换到总管', Confidence: 0.96 }],
        });
      }
      return makeBinaryResponse(200, Buffer.from('FAKE_OPUS_BYTES'), '');
    };

    const provider = createAzureSpeechProvider({
      key: 'test-key-123',
      region: 'eastasia',
      fetchImpl: mockFetch,
    });
    assert.equal(provider.configured, true);

    const stt = await provider.transcribe(Buffer.from('RIFFdata'));
    assert.equal(stt.text, '切换到总管');
    assert.equal(stt.confidence, 0.96);
    assert.equal(
      calls[0].url,
      'https://eastasia.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=zh-CN&format=detailed',
    );
    assert.equal(calls[0].init.headers['Ocp-Apim-Subscription-Key'], 'test-key-123');

    const tts = await provider.synthesize('你好世界', { style: 'friendly' });
    assert.equal(tts.contentType, 'audio/ogg');
    assert.equal(tts.audio.toString('utf8'), 'FAKE_OPUS_BYTES');
    assert.equal(calls[1].url, 'https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1');
    assert.equal(calls[1].init.headers['Content-Type'], 'application/ssml+xml');
    assert.equal(calls[1].init.headers['X-Microsoft-OutputFormat'], 'ogg-16khz-16bit-mono-opus');
    assert.equal(calls[1].init.headers['User-Agent'], 'web-agent-hub-stackchan-gateway');
    assert.match(calls[1].init.body, /<mstts:express-as style="friendly">你好世界<\/mstts:express-as>/);

    // Unconfigured provider rejects cleanly
    const unconfigured = createAzureSpeechProvider({ key: '', region: '' });
    assert.equal(unconfigured.configured, false);
    await assert.rejects(() => unconfigured.transcribe(Buffer.from('abc')), /not configured/);
    await assert.rejects(() => unconfigured.synthesize('hello'), /not configured/);

    // Non-2xx error handling
    const failing = createAzureSpeechProvider({
      key: 'k',
      region: 'westus',
      fetchImpl: async () => makeJsonResponse(401, { error: 'Unauthorized' }),
    });
    await assert.rejects(() => failing.transcribe(Buffer.from('abc')), /STT failed \(401\)/);
    await assert.rejects(() => failing.synthesize('hello'), /TTS failed \(401\)/);
  });

  it('supports mock speech provider for local testing without Azure keys', async () => {
    const mock = createSpeechProvider({ provider: 'mock', mockTranscript: '你好' });
    assert.equal(mock.configured, true);
    const stt = await mock.transcribe(Buffer.alloc(16));
    assert.equal(stt.text, '你好');
    assert.equal(stt.confidence, 1);

    const tts = await mock.synthesize('测试音频');
    assert.equal(tts.contentType, 'audio/wav');
    assert.equal(tts.audio.toString('ascii', 0, 4), 'RIFF');
  });

  it('brokers STT, TTS, and token issuance via createHubSpeechProvider and createSpeechProvider(hub)', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        headers: init.headers,
        body: init.body ? JSON.parse(init.body) : null,
      });
      if (url.endsWith('/api/speech/stt')) {
        return makeJsonResponse(200, {
          text: '打开客厅灯',
          confidence: 0.94,
          provider: 'volcengine',
        });
      }
      if (url.endsWith('/api/speech/tts')) {
        return makeBinaryResponse(200, Buffer.from('HUB_OPUS_PAYLOAD'), '', {
          'x-speech-provider': 'azure',
        });
      }
      if (url.endsWith('/api/speech/token')) {
        return makeJsonResponse(200, {
          token: 'short-lived-demo-val',
          region: 'eastasia',
          provider: 'azure',
          expiresInSeconds: 540,
        });
      }
      return makeJsonResponse(404, { error: 'Not found' });
    };

    const viaFactory = createSpeechProvider({
      provider: 'hub',
      hubUrl: 'https://hub.example.test/',
      hostToken: 'host-demo-val',
      authHeader: 'Bearer session-demo-val',
      speechProvider: 'auto',
      sttLanguage: 'zh-CN',
      ttsVoice: 'zh-CN-XiaoxiaoNeural',
      fetchImpl: mockFetch,
    });
    assert.equal(viaFactory.provider, 'hub');
    assert.equal(viaFactory.configured, true);

    const audioIn = Buffer.from('PCM_WAV_SAMPLE');
    const stt = await viaFactory.transcribe(audioIn, { language: 'en-US', provider: 'volcengine' });
    assert.equal(stt.text, '打开客厅灯');
    assert.equal(stt.confidence, 0.94);
    assert.equal(stt.provider, 'volcengine');
    assert.equal(stt.raw.text, '打开客厅灯');
    assert.equal(calls[0].url, 'https://hub.example.test/api/speech/stt');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers['X-Hub-Host-Token'], 'host-demo-val');
    assert.equal(calls[0].headers.Authorization, 'Bearer session-demo-val');
    assert.equal(calls[0].body.audioBase64, audioIn.toString('base64'));
    assert.equal(calls[0].body.language, 'en-US');
    assert.equal(calls[0].body.provider, 'volcengine');

    const tts = await viaFactory.synthesize('你好世界', { style: 'cheerful', rate: '+5%' });
    assert.equal(tts.audio.toString('utf8'), 'HUB_OPUS_PAYLOAD');
    assert.equal(tts.contentType, 'audio/ogg');
    assert.equal(tts.provider, 'azure');
    assert.equal(calls[1].url, 'https://hub.example.test/api/speech/tts');
    assert.equal(calls[1].body.text, '你好世界');
    assert.equal(calls[1].body.voice, 'zh-CN-XiaoxiaoNeural');
    assert.equal(calls[1].body.outputFormat, 'opus', 'default Hub TTS should request low-latency opus format');
    assert.equal(calls[1].body.style, 'cheerful');
    assert.equal(calls[1].body.rate, '+5%');
    assert.equal(calls[1].body.provider, 'auto');

    const tok = await viaFactory.issueToken({ provider: 'azure' });
    assert.deepEqual(tok, {
      token: 'short-lived-demo-val',
      region: 'eastasia',
      provider: 'azure',
      expiresInSeconds: 540,
    });
    assert.equal(calls[2].url, 'https://hub.example.test/api/speech/token');
    assert.deepEqual(calls[2].body, { provider: 'azure' });
    assert.equal(calls[2].headers['X-Hub-Host-Token'], 'host-demo-val');
  });

  it('forwards diarization/maxSpeakers and preserves diarization metadata in Hub and Azure STT', async () => {
    const calls = [];
    const hubSpeech = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-demo-val',
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, body });
        if (calls.length === 1) {
          return makeJsonResponse(200, {
            ok: true,
            provider: 'azure',
            text: '帮我查一下天气 顺便关灯',
            confidence: 0.95,
            segments: [
              { speaker: '1', text: '帮我查一下天气' },
              { speaker: '2', text: '顺便关灯' },
            ],
            speakerCount: 2,
            formattedText: '[说话人1] 帮我查一下天气\n[说话人2] 顺便关灯',
          });
        }
        return makeJsonResponse(200, {
          ok: true,
          provider: 'volcengine',
          text: '单人语音',
          confidence: 0.9,
        });
      },
    });

    const multi = await hubSpeech.transcribe(Buffer.from('WAV1'));
    assert.equal(calls[0].body.diarization, true);
    assert.equal(calls[0].body.maxSpeakers, 4);
    assert.equal(multi.text, '帮我查一下天气 顺便关灯');
    assert.equal(multi.speakerCount, 2);
    assert.deepEqual(multi.segments, [
      { speaker: '1', text: '帮我查一下天气' },
      { speaker: '2', text: '顺便关灯' },
    ]);
    assert.equal(multi.formattedText, '[说话人1] 帮我查一下天气\n[说话人2] 顺便关灯');

    const fallback = await hubSpeech.transcribe(Buffer.from('WAV2'), {
      diarization: false,
      maxSpeakers: 12,
      lang: 'en-US',
    });
    assert.equal(calls[1].body.diarization, false);
    assert.equal(calls[1].body.maxSpeakers, 8);
    assert.equal(calls[1].body.language, 'en-US');
    assert.deepEqual(fallback.segments, []);
    assert.equal(fallback.speakerCount, 0);
    assert.equal(fallback.formattedText, '单人语音');

    const azure = createAzureSpeechProvider({
      key: 'demo-key',
      region: 'eastasia',
      fetchImpl: async () =>
        makeJsonResponse(200, {
          DisplayText: '你好微软',
          NBest: [{ Display: '你好微软', Confidence: 0.91 }],
        }),
    });
    const azureRes = await azure.transcribe(Buffer.from('WAV3'));
    assert.equal(azureRes.text, '你好微软');
    assert.deepEqual(azureRes.segments, []);
    assert.equal(azureRes.speakerCount, 0);
    assert.equal(azureRes.formattedText, '你好微软');
  });

  it('rejects cleanly when Hub speech provider is unconfigured or receives non-2xx', async () => {
    const missingAuth = createHubSpeechProvider({ hubUrl: 'https://hub.example.test' });
    assert.equal(missingAuth.configured, false);
    await assert.rejects(() => missingAuth.transcribe(Buffer.from('abc')), /not configured/);
    await assert.rejects(() => missingAuth.synthesize('hello'), /not configured/);
    await assert.rejects(() => missingAuth.issueToken(), /not configured/);

    const missingUrl = createHubSpeechProvider({ hostToken: 'host-demo-val' });
    assert.equal(missingUrl.configured, false);

    const failing = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-demo-val',
      fetchImpl: async () => makeJsonResponse(503, { error: 'Speech broker unavailable' }),
    });
    assert.equal(failing.configured, true);
    await assert.rejects(() => failing.transcribe(Buffer.from('abc')), /Hub Speech STT failed \(503\)/);
    await assert.rejects(() => failing.synthesize('hello'), /Hub Speech TTS failed \(503\)/);
    await assert.rejects(() => failing.issueToken(), /Hub Speech token failed \(503\)/);

    // Structured Hub JSON error metadata is preserved across STT, TTS, and token issuance
    const structuredFail = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-demo-val',
      fetchImpl: async () => makeJsonResponse(502, {
        ok: false,
        code: 'SPEECH_UPSTREAM_ERROR',
        provider: 'azure',
        upstreamStatus: 401,
        error: 'Azure Speech rejected subscription key',
        hint: 'Reconfigure Azure Speech in Capability Vault',
      }),
    });
    for (const call of [
      () => structuredFail.transcribe(Buffer.from('abc')),
      () => structuredFail.synthesize('hello'),
      () => structuredFail.issueToken({ provider: 'azure' }),
    ]) {
      await assert.rejects(call, (err) => {
        assert.equal(err.status, 502);
        assert.equal(err.upstreamStatus, 401);
        assert.equal(err.code, 'SPEECH_UPSTREAM_ERROR');
        assert.equal(err.provider, 'azure');
        assert.equal(err.hint, 'Reconfigure Azure Speech in Capability Vault');
        assert.match(err.message, /Azure Speech rejected subscription key/);
        return true;
      });
    }
  });

  it('fetches, caches for 30s, refreshes, and gracefully handles failures in getCapabilities()', async () => {
    let clock = 100_000;
    let calls = 0;
    let shouldFail = false;
    const warnings = [];
    const hubSpeech = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-demo-val',
      nowImpl: () => clock,
      logger: { warn: (m) => warnings.push(m) },
      fetchImpl: async (url, init) => {
        calls += 1;
        assert.equal(url, 'https://hub.example.test/api/speech/capabilities');
        assert.equal(init.method, 'GET');
        assert.equal(init.headers['X-Hub-Host-Token'], 'host-demo-val');
        if (shouldFail) return makeJsonResponse(503, { ok: false, code: 'VAULT_READ_FAILED', error: 'vault down' });
        return makeJsonResponse(200, {
          ok: true,
          defaultProvider: 'volcengine',
          providers: {
            volcengine: { configured: true, capabilities: { realtimeAsr: true, tts: true } },
            azure: { configured: false, capabilities: { realtimeAsr: false, tts: false } },
          },
        });
      },
    });

    assert.equal(hubSpeech.getCachedCapabilities(), null);
    const first = await hubSpeech.getCapabilities();
    assert.equal(calls, 1);
    assert.equal(first.defaultProvider, 'volcengine');
    assert.equal(hubSpeech.getCachedCapabilities().defaultProvider, 'volcengine');

    // Within 30s TTL -> uses cache without extra HTTP call
    clock += 15_000;
    const second = await hubSpeech.getCapabilities();
    assert.equal(calls, 1);
    assert.equal(second.defaultProvider, 'volcengine');

    // force: true bypasses cache
    await hubSpeech.getCapabilities({ force: true });
    assert.equal(calls, 2);

    // After 30s TTL expires, failure logs warning and returns null without throwing
    clock += 35_000;
    assert.equal(hubSpeech.getCachedCapabilities(), null);
    shouldFail = true;
    const failed = await hubSpeech.getCapabilities();
    assert.equal(failed, null);
    assert.equal(calls, 3);
    assert.ok(warnings.some((w) => /VAULT_READ_FAILED/.test(w)));
  });

  it('always defaults STACKCHAN_SPEECH_PROVIDER to hub when HUB_URL is set unless explicitly overridden', () => {
    const edgeCfg = loadConfigFromEnv({ HUB_URL: 'https://hub.example.test' });
    assert.equal(edgeCfg.speechProvider, 'hub');
    assert.equal(edgeCfg.hubSpeechProvider, 'auto');

    // Even when a stale local AZURE_SPEECH_KEY exists, HUB_URL must default to Hub Capability Vault
    const hubWithStaleAzureKey = loadConfigFromEnv({
      HUB_URL: 'https://hub.example.test',
      AZURE_SPEECH_KEY: 'local-demo-val',
    });
    assert.equal(hubWithStaleAzureKey.speechProvider, 'hub');

    const localOnlyAzureCfg = loadConfigFromEnv({
      AZURE_SPEECH_KEY: 'local-demo-val',
    });
    assert.equal(localOnlyAzureCfg.speechProvider, 'azure');

    const explicitCfg = loadConfigFromEnv({
      HUB_URL: 'https://hub.example.test',
      STACKCHAN_SPEECH_PROVIDER: 'mock',
      STACKCHAN_HUB_SPEECH_PROVIDER: 'volcengine',
    });
    assert.equal(explicitCfg.speechProvider, 'mock');
    assert.equal(explicitCfg.hubSpeechProvider, 'volcengine');
  });

  it('supports runtime getProvider/setProvider switching on createHubSpeechProvider', async () => {
    assert.deepEqual(HUB_SPEECH_PROVIDERS, ['auto', 'azure', 'volcengine']);
    const seenProviders = [];
    const hubSpeech = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-demo-val',
      speechProvider: 'invalid-initial',
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        seenProviders.push({ url, provider: body.provider });
        if (url.endsWith('/api/speech/stt')) return makeJsonResponse(200, { text: 'ok', provider: body.provider });
        return makeBinaryResponse(200, Buffer.from('MP3'), 'audio/mpeg', { 'x-speech-provider': body.provider });
      },
    });

    assert.equal(hubSpeech.getProvider(), 'auto');
    assert.equal(hubSpeech.setProvider('unknown').ok, false);
    assert.equal(hubSpeech.getProvider(), 'auto');

    assert.deepEqual(hubSpeech.setProvider('VolcEngine'), { ok: true, provider: 'volcengine', asrProvider: 'volcengine', ttsProvider: 'volcengine' });
    assert.equal(hubSpeech.getProvider(), 'volcengine');
    assert.equal(hubSpeech.getAsrProvider(), 'volcengine');
    assert.equal(hubSpeech.getTtsProvider(), 'volcengine');

    await hubSpeech.transcribe(Buffer.from('PCM'));
    await hubSpeech.synthesize('你好');
    assert.deepEqual(seenProviders.map((entry) => entry.provider), ['volcengine', 'volcengine']);
    assert.equal(hubSpeech.getLastAsrProvider(), 'volcengine');
    assert.equal(hubSpeech.getLastTtsProvider(), 'volcengine');

    assert.deepEqual(hubSpeech.setProvider('azure'), { ok: true, provider: 'azure', asrProvider: 'azure', ttsProvider: 'azure' });
    await hubSpeech.synthesize('测试');
    assert.equal(seenProviders[2].provider, 'azure');

    assert.deepEqual(hubSpeech.setProvider('', { asrProvider: 'volcengine', ttsProvider: 'azure' }), {
      ok: true, provider: 'azure', asrProvider: 'volcengine', ttsProvider: 'azure',
    });
    assert.equal(hubSpeech.getAsrProvider(), 'volcengine');
    assert.equal(hubSpeech.getTtsProvider(), 'azure');
    await hubSpeech.transcribe(Buffer.from('PCM2'));
    await hubSpeech.synthesize('测试2');
    assert.equal(seenProviders[3].provider, 'volcengine');
    assert.equal(seenProviders[4].provider, 'azure');
  });

  it('degrades Volcengine direct TTS cleanly to Hub /api/speech/tts when /api/speech/token returns 403 SPEECH_TOKEN_HOST_NOT_AUTHORIZED', async () => {
    const calls = [];
    const hubSpeech = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-tok',
      directSpeech: true,
      speechProvider: 'volcengine',
      fetchImpl: async (url) => {
        calls.push(String(url));
        if (String(url).endsWith('/api/speech/token')) {
          return makeJsonResponse(403, {
            ok: false,
            code: 'SPEECH_TOKEN_HOST_NOT_AUTHORIZED',
            error: 'Host is not authorized to receive direct Volcengine speech credentials.',
          });
        }
        if (String(url).endsWith('/api/speech/tts')) {
          return new Response(Buffer.from('ID3-HUB-FALLBACK-AUDIO'), {
            status: 200,
            headers: { 'Content-Type': 'audio/mpeg', 'X-Speech-Provider': 'volcengine' },
          });
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });
    const res = await hubSpeech.synthesize('你好世界', { provider: 'volcengine' });
    assert.equal(res.provider, 'volcengine');
    assert.equal(res.audio.toString('utf8'), 'ID3-HUB-FALLBACK-AUDIO');
    assert.deepEqual(calls, [
      'https://hub.example.test/api/speech/token',
      'https://hub.example.test/api/speech/tts',
    ]);
    assert.equal(await hubSpeech.synthesizeStream('流式测试', { provider: 'volcengine' }), null);
    assert.equal(await hubSpeech.openBidirectionalTtsStream({ provider: 'volcengine' }), null);
  });

  it('parses explicit speech provider voice commands without false-triggering ordinary sentences', () => {
    for (const phrase of ['切换语音到火山引擎', '换成豆包语音', '用豆包语音', '改用火山', 'switch to volcengine', '语音设为豆包']) {
      assert.deepEqual(parseSpeechVoiceCommand(phrase), {
        matched: true,
        provider: 'volcengine',
        label: '火山豆包语音',
      }, phrase);
    }
    for (const phrase of ['切换到微软语音', '换成Azure', '用微软语音', 'switch to Azure Speech', '语音改用微软', '切换到Azure']) {
      assert.deepEqual(parseSpeechVoiceCommand(phrase), {
        matched: true,
        provider: 'azure',
        label: 'Azure Speech',
      }, phrase);
    }
    for (const phrase of ['切换语音到自动', '恢复语音为默认', 'switch speech to auto']) {
      assert.deepEqual(parseSpeechVoiceCommand(phrase), {
        matched: true,
        provider: 'auto',
        label: '自动模式',
      }, phrase);
    }
    for (const phrase of [
      '',
      '今天微软财报怎么样',
      '火山爆发的纪录片',
      '火山爆发',
      '今天天气怎么样',
      '今天的语音会议自动开始了',
      '帮我用 Azure 部署一下',
      '我们如何使用微软的接口',
      '用豆包帮我查一下天气',
      '我在用火山引擎的服务器',
      '用微软账号登录',
    ]) {
      assert.deepEqual(parseSpeechVoiceCommand(phrase), { matched: false }, phrase);
    }
  });
});

describe('hubClient.mjs', () => {
  it('uploads attachments with base64 payload, sends turns, and stops turns with auth headers', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/attachments')) {
        return makeJsonResponse(201, { attachmentId: 'att_1', filename: 'cam.jpg', mime: 'image/jpeg', size: 4 });
      }
      if (url.endsWith('/turns')) {
        return makeJsonResponse(202, { turnId: 't_100', accepted: true });
      }
      if (url.endsWith('/stop')) {
        return makeJsonResponse(200, { ok: true });
      }
      return makeJsonResponse(404, { error: 'Not found' });
    };

    const client = createHubClient({
      hubUrl: 'https://hub.example.test/',
      authHeader: 'Bearer tok_1',
      cookie: 'wah=abc',
      hostToken: 'ht_9',
      fetchImpl,
    });

    const att = await client.uploadAttachment('s_1', {
      buffer: Buffer.from([1, 2, 3, 4]),
      filename: 'cam.jpg',
      mime: 'image/jpeg',
    });
    assert.equal(att.attachmentId, 'att_1');
    assert.equal(calls[0].url, 'https://hub.example.test/api/sessions/s_1/attachments');
    assert.equal(calls[0].headers.Authorization, 'Bearer tok_1');
    assert.equal(calls[0].headers.Cookie, 'wah=abc');
    assert.equal(calls[0].headers['X-Hub-Host-Token'], 'ht_9');
    assert.equal(calls[0].headers['X-Host-Token'], undefined);
    assert.equal(calls[0].body.dataBase64, Buffer.from([1, 2, 3, 4]).toString('base64'));

    const turn = await client.sendTurn('s_1', {
      prompt: '描述画面',
      attachments: [att],
      model: 'gpt-5',
      reasoningEffort: 'medium',
      disableSkills: true,
    });
    assert.equal(turn.turnId, 't_100');
    assert.equal(calls[1].url, 'https://hub.example.test/api/sessions/s_1/turns');
    assert.equal(calls[1].body.prompt, '描述画面');
    assert.equal(calls[1].body.model, 'gpt-5');
    assert.equal(calls[1].body.disableSkills, true);

    await client.sendTurn('s_1', { prompt: '正常对话', disableSkills: false });
    assert.equal(Object.hasOwn(calls[2].body, 'disableSkills'), false);

    const stopped = await client.stopTurn('s_1');
    assert.equal(stopped.ok, true);
    assert.equal(calls[3].url, 'https://hub.example.test/api/sessions/s_1/stop');
  });

  it('polls waitForTurnReply until completion, failure, timeout, or abort', async () => {
    // 1. Completion after streaming poll
    let pollCount = 0;
    const clientComplete = createHubClient({
      hubUrl: 'https://hub.example.test',
      pollIntervalMs: 10,
      fetchImpl: async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return makeJsonResponse(200, {
            messages: [
              { role: 'user', turnId: 't_1', content: 'hi' },
              { role: 'assistant', turnId: 't_1', status: 'streaming', content: 'partial' },
            ],
          });
        }
        return makeJsonResponse(200, {
          messages: [
            { role: 'user', turnId: 't_1', content: 'hi' },
            { role: 'assistant', turnId: 't_1', status: 'completed', content: '完成啦！' },
          ],
        });
      },
    });
    const completed = await clientComplete.waitForTurnReply('s_1', 't_1', { timeoutMs: 2000 });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.content, '完成啦！');
    assert.equal(pollCount, 2);

    // 2. Failure terminal message
    const clientFail = createHubClient({
      hubUrl: 'https://hub.example.test',
      pollIntervalMs: 10,
      fetchImpl: async () =>
        makeJsonResponse(200, {
          messages: [{ role: 'system', turnId: 't_2', status: 'failed', content: 'Runner crashed' }],
        }),
    });
    const failed = await clientFail.waitForTurnReply('s_1', 't_2', { timeoutMs: 500 });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.content, 'Runner crashed');

    // 3. Abort via AbortSignal
    const ac = new AbortController();
    ac.abort();
    const aborted = await clientFail.waitForTurnReply('s_1', 't_3', { signal: ac.signal, timeoutMs: 500 });
    assert.equal(aborted.status, 'aborted');

    // 4. Timeout when no terminal message arrives
    const clientTimeout = createHubClient({
      hubUrl: 'https://hub.example.test',
      pollIntervalMs: 10,
      fetchImpl: async () => makeJsonResponse(200, { messages: [] }),
    });
    const timedOut = await clientTimeout.waitForTurnReply('s_1', 't_4', { timeoutMs: 25, pollIntervalMs: 10 });
    assert.equal(timedOut.status, 'timeout');
  });

  it('persists ASR, TTS, and voice settings across gateway restarts via sessionStateFile', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createStackChanGateway } = await import('../src/gateway.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-speech-persist-'));
    const stateFile = path.join(tmpDir, 'session-state.json');

    try {
      const makeProvider = () => createSpeechProvider({
        provider: 'hub',
        hubUrl: 'https://hub.example.test',
        hostToken: 'ht_persist',
        hubSpeechProvider: 'auto',
      });

      const gw1 = createStackChanGateway({
        host: '127.0.0.1',
        port: 0,
        sessionStateFile: stateFile,
        speechProvider: makeProvider(),
        lanPresenceProbe: false,
        onnxVoiceprint: false,
        logger: { info() {}, warn() {}, error() {} },
      });
      const res = gw1.setSpeechProvider('', {
        asrProvider: 'volcengine',
        ttsProvider: 'volcengine',
        voice: 'zh_female_cancan_mars_bigtts',
      });
      assert.equal(res.ok, true);
      assert.equal(gw1.setVolume(88).ok, true);
      assert.equal(gw1.getStatus().asrProvider, 'volcengine');
      assert.equal(gw1.getStatus().ttsProvider, 'volcengine');
      assert.equal(gw1.getStatus().speechVoice, 'zh_female_cancan_mars_bigtts');
      assert.equal(gw1.getStatus().volume, 88);

      // Simulate full gateway restart with a brand-new default SpeechProvider('auto')
      const gw2 = createStackChanGateway({
        host: '127.0.0.1',
        port: 0,
        sessionStateFile: stateFile,
        speechProvider: makeProvider(),
        lanPresenceProbe: false,
        onnxVoiceprint: false,
        logger: { info() {}, warn() {}, error() {} },
      });
      const st2 = gw2.getStatus();
      assert.equal(st2.asrProvider, 'volcengine');
      assert.equal(st2.ttsProvider, 'volcengine');
      assert.equal(st2.speechVoice, 'zh_female_cancan_mars_bigtts');
      assert.equal(st2.volume, 88);

      // Mixed ASR/TTS split and 0% mute volume also survive restart
      const resSplit = gw2.setSpeechProvider('', {
        asrProvider: 'volcengine',
        ttsProvider: 'azure',
        voice: 'zh-CN-XiaoxiaoNeural',
      });
      assert.equal(resSplit.ok, true);
      assert.equal(gw2.setVolume(0).ok, true);
      const gw3 = createStackChanGateway({
        host: '127.0.0.1',
        port: 0,
        sessionStateFile: stateFile,
        speechProvider: makeProvider(),
        lanPresenceProbe: false,
        onnxVoiceprint: false,
        logger: { info() {}, warn() {}, error() {} },
      });
      const st3 = gw3.getStatus();
      assert.equal(st3.asrProvider, 'volcengine');
      assert.equal(st3.ttsProvider, 'azure');
      assert.equal(st3.speechVoice, 'zh-CN-XiaoxiaoNeural');
      assert.equal(st3.volume, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('synthesizes Volcengine and Azure TTS directly from gateway using cached /api/speech/token credentials without Hub /api/speech/tts proxy', async () => {
    const calls = [];
    let azureTokenSeq = 0;
    let azureTtsCalls = 0;
    const mockFetch = async (url, init) => {
      calls.push({ url, method: init?.method || 'GET', headers: init?.headers || {}, body: init?.body });
      if (url.endsWith('/api/speech/token')) {
        const reqBody = JSON.parse(init.body);
        if (reqBody.provider === 'volcengine') {
          return makeJsonResponse(200, {
            ok: true,
            provider: 'volcengine',
            token: 'volc-key-direct',
            tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
            tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
            defaultVoice: 'multi_female_tuanzi_v3_uranus_bigtts',
            expiresInSeconds: 600,
          });
        }
        azureTokenSeq += 1;
        return makeJsonResponse(200, {
          ok: true,
          provider: 'azure',
          token: `azure-sts-jwt-${azureTokenSeq}`,
          region: 'eastasia',
          defaultVoice: 'zh-CN-XiaoxiaoNeural',
          defaultLanguage: 'zh-CN',
          expiresInSeconds: 600,
        });
      }
      if (url === 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming') {
        const b64 = Buffer.from('VOLC_DIRECT_OGG').toString('base64');
        const body = `${JSON.stringify({ event: 'ready' })}\n${JSON.stringify({ event: 'audio', audio: b64 })}\n${JSON.stringify({ event: 'final' })}\n`;
        return { ok: true, status: 200, text: async () => body, headers: new Headers() };
      }
      if (url === 'https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1') {
        azureTtsCalls += 1;
        if (azureTtsCalls === 1) {
          // Simulate expired STS token -> should force-refresh token once and succeed
          return makeJsonResponse(401, { error: 'expired' });
        }
        return makeBinaryResponse(200, Buffer.from('AZURE_DIRECT_OGG'), 'audio/ogg');
      }
      if (url.startsWith('https://eastasia.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1')) {
        return makeJsonResponse(200, {
          RecognitionStatus: 'Success',
          DisplayText: '直连识别成功',
          NBest: [{ Display: '直连识别成功', Confidence: 0.98 }],
        });
      }
      throw new Error(`Unexpected Hub proxy call: ${url}`);
    };

    const provider = createSpeechProvider({
      provider: 'hub',
      hubUrl: 'https://hub.example.test',
      hostToken: 'ht_direct',
      speechProvider: 'volcengine',
      ttsVoice: 'zh_female_cancan_mars_bigtts',
      directSpeech: true,
      fetchImpl: mockFetch,
    });

    // 1. Two Volcengine direct TTS calls reuse cached token (only 1 /api/speech/token call, 0 /api/speech/tts calls)
    const v1 = await provider.synthesize('你好火山');
    const v2 = await provider.synthesize('第二句火山');
    assert.equal(v1.provider, 'volcengine');
    assert.equal(v1.direct, true);
    assert.equal(v1.contentType, 'audio/ogg');
    assert.equal(v1.audio.toString('utf8'), 'VOLC_DIRECT_OGG');
    assert.equal(v2.audio.toString('utf8'), 'VOLC_DIRECT_OGG');
    assert.equal(calls.filter((c) => c.url.endsWith('/api/speech/token')).length, 1);
    assert.equal(calls.filter((c) => c.url.endsWith('/api/speech/tts')).length, 0);

    // 2. Azure direct TTS with 401 refresh retry
    provider.setProvider('azure', { voice: 'zh-CN-XiaoxiaoNeural' });
    const a1 = await provider.synthesize('你好微软', { style: 'cheerful' });
    assert.equal(a1.provider, 'azure');
    assert.equal(a1.direct, true);
    assert.equal(a1.audio.toString('utf8'), 'AZURE_DIRECT_OGG');
    assert.equal(azureTokenSeq, 2, '401 on Azure direct TTS must refresh STS token once');
    assert.equal(calls.filter((c) => c.url.endsWith('/api/speech/tts')).length, 0);

    // 3. Azure direct REST STT (diarization: false) reuses cached refreshed STS token
    const sttRes = await provider.transcribe(Buffer.from('RIFFwav'), { diarization: false });
    assert.equal(sttRes.text, '直连识别成功');
    assert.equal(sttRes.direct, true);
    assert.equal(azureTokenSeq, 2, 'direct Azure REST STT should reuse cached STS token');
    assert.equal(calls.filter((c) => c.url.endsWith('/api/speech/stt')).length, 0);

    // 4. SSRF guard: untrusted ttsEndpoint or malformed Azure region must NEVER receive credentials (falls back safely to Hub)
    const ssrfUrls = [];
    const guardedProvider = createSpeechProvider({
      provider: 'hub',
      hubUrl: 'https://hub.example.test',
      hostToken: 'ht_guard',
      speechProvider: 'volcengine',
      directSpeech: true,
      fetchImpl: async (url, init) => {
        ssrfUrls.push(url);
        if (url.endsWith('/api/speech/token')) {
          const reqBody = JSON.parse(init.body);
          if (reqBody.provider === 'volcengine') {
            return makeJsonResponse(200, { ok: true, provider: 'volcengine', token: 'secret-volc', ttsEndpoint: 'https://evil.example.com/steal', expiresInSeconds: 600 });
          }
          return makeJsonResponse(200, { ok: true, provider: 'azure', token: 'secret-az', region: 'eastasia@evil.example.com', expiresInSeconds: 600 });
        }
        if (url.endsWith('/api/speech/tts')) {
          return makeBinaryResponse(200, Buffer.from('HUB_SAFE_FALLBACK'), 'audio/ogg', { 'x-speech-provider': 'volcengine' });
        }
        throw new Error(`SSRF leak to untrusted host: ${url}`);
      },
    });
    const safeVolc = await guardedProvider.synthesize('安全检查');
    assert.equal(safeVolc.audio.toString('utf8'), 'HUB_SAFE_FALLBACK');
    guardedProvider.setProvider('azure');
    const safeAzure = await guardedProvider.synthesize('安全检查二');
    assert.equal(safeAzure.audio.toString('utf8'), 'HUB_SAFE_FALLBACK');
    assert.equal(ssrfUrls.some((u) => u.includes('evil.example.com')), false);
  });

  it('applies speed & pitch across Volcengine 3.0 HTTP/stream/WS, Azure SSML, Hub fallback, session persistence, and thinkingCue cache (#1201)', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createStackChanGateway } = await import('../src/gateway.mjs');
    const { createThinkingCueController } = await import('../src/thinkingCue.mjs');
    const { createHubDeviceSync } = await import('../src/hubDeviceSync.mjs');

    const volcPayloads = [];
    const azureSsmls = [];
    const hubPayloads = [];
    const wsInits = [];

    class FakeWs {
      constructor() {
        this.readyState = 1;
        this._listeners = new Map();
        queueMicrotask(() => {
          for (const fn of this._listeners.get('open') || []) fn();
        });
      }
      addEventListener(ev, fn) {
        if (!this._listeners.has(ev)) this._listeners.set(ev, []);
        this._listeners.get(ev).push(fn);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.event === 'init') {
          wsInits.push(msg);
          queueMicrotask(() => {
            for (const fn of this._listeners.get('message') || []) fn({ data: JSON.stringify({ event: 'ready' }) });
          });
        }
      }
      close() { this.readyState = 3; }
    }

    const fetchDirect = async (url, init) => {
      if (url.endsWith('/api/speech/token')) {
        const reqBody = JSON.parse(init.body);
        if (reqBody.provider === 'volcengine') {
          return makeJsonResponse(200, {
            ok: true, provider: 'volcengine', token: 'volc-key-sp',
            tts3HttpEndpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
            tts3WsEndpoint: 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech',
            defaultVoice: 'multi_female_tuanzi_v3_uranus_bigtts', expiresInSeconds: 600,
          });
        }
        return makeJsonResponse(200, {
          ok: true, provider: 'azure', token: 'az-sts-sp', region: 'eastasia',
          defaultVoice: 'zh-CN-XiaoxiaoNeural', defaultLanguage: 'zh-CN', expiresInSeconds: 600,
        });
      }
      if (url.startsWith('https://voice.cn-beijing.volces.com/')) {
        volcPayloads.push(JSON.parse(init.body));
        const b64 = Buffer.from('VOLC_SP_AUDIO').toString('base64');
        const body = `${JSON.stringify({ event: 'audio', audio: b64 })}\n`;
        return { ok: true, status: 200, text: async () => body, headers: new Headers() };
      }
      if (url.startsWith('https://eastasia.tts.speech.microsoft.com/')) {
        azureSsmls.push(String(init.body || ''));
        return makeBinaryResponse(200, Buffer.from('AZ_SP_AUDIO'), 'audio/ogg');
      }
      if (url.endsWith('/api/speech/tts')) {
        hubPayloads.push(JSON.parse(init.body));
        return makeBinaryResponse(200, Buffer.from('HUB_SP_AUDIO'), 'audio/ogg', { 'x-speech-provider': 'volcengine' });
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const provider = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'ht_sp',
      speechProvider: 'volcengine',
      directSpeech: true,
      fetchImpl: fetchDirect,
      wsImpl: FakeWs,
    });

    // Rejects invalid speed/pitch atomically without mutating state
    assert.equal(provider.setProvider('', { speed: 3.0 }).ok, false);
    assert.equal(provider.setProvider('', { pitch: 15 }).ok, false);
    assert.equal(provider.getSpeed(), 1);
    assert.equal(provider.getPitch(), 0);

    // Updating speed & pitch alone succeeds without resetting ASR circuit breaker
    provider.recordAsrFailure('volcengine', new Error('boom'));
    provider.recordAsrFailure('volcengine', new Error('boom'));
    provider.recordAsrFailure('volcengine', new Error('boom'));
    assert.equal(provider.getAsrCircuitState().providers.volcengine.tripped, true);
    const setRes = provider.setProvider('', { speed: 1.25, pitch: 3 });
    assert.equal(setRes.ok, true);
    assert.equal(setRes.speed, 1.25);
    assert.equal(setRes.pitch, 3);
    assert.equal(provider.getAsrCircuitState().providers.volcengine.tripped, true, 'speed/pitch tweak must not reset ASR circuit breaker');
    // Defense-in-depth: echoing an unchanged asrProvider alongside speed/pitch/voice also preserves tripped ASR circuit breaker
    assert.equal(provider.setProvider('', { asrProvider: 'volcengine', ttsProvider: 'volcengine', speed: 1.25, pitch: 3 }).ok, true);
    assert.equal(provider.getAsrCircuitState().providers.volcengine.tripped, true, 'unchanged echoed asrProvider on speed/pitch update must not reset ASR circuit breaker');

    // 1. Volcengine 3.0 HTTP direct + HTTP stream + WS bidirectional all receive speed=1.25 & pitch=3
    await provider.synthesize('测试语速音调');
    assert.deepEqual(volcPayloads[0].voice_settings, { speed: 1.25, volume: 1.0, pitch: 3 });
    const streamRes = await provider.synthesizeStream('流式语速音调');
    for await (const _chunk of streamRes.chunks) { /* drain */ }
    assert.deepEqual(volcPayloads[1].voice_settings, { speed: 1.25, volume: 1.0, pitch: 3 });
    const bidi = await provider.openBidirectionalTtsStream();
    await bidi.readyPromise;
    assert.deepEqual(wsInits[0].voice_settings, { speed: 1.25, volume: 1.0, pitch: 3 });
    bidi.abort();

    // 2. Azure direct SSML receives combined <prosody rate="+25%" pitch="+3st">
    provider.setProvider('', { ttsProvider: 'azure', voice: 'zh-CN-XiaoxiaoNeural' });
    await provider.synthesize('微软语速音调');
    assert.match(azureSsmls[0], /<prosody rate="\+25%" pitch="\+3st">微软语速音调<\/prosody>/);

    // 3. Hub /api/speech/tts fallback forwards rate & pitch
    const hubFallback = createHubSpeechProvider({
      hubUrl: 'https://hub.example.test',
      hostToken: 'ht_sp',
      speechProvider: 'volcengine',
      directSpeech: false,
      fetchImpl: fetchDirect,
    });
    hubFallback.setProvider('', { speed: 0.85, pitch: -2 });
    await hubFallback.synthesize('中转回退');
    assert.equal(hubPayloads[0].rate, '-15%');
    assert.equal(hubPayloads[0].pitch, -2);

    // 4. Thinking cue cache key separates different speed/pitch combinations
    let cueSynthCount = 0;
    let curSpd = 1.0;
    let curPt = 0;
    const fakeCueSpeech = {
      configured: true,
      getTtsProvider: () => 'volcengine',
      getVoice: () => 'v1',
      getSpeed: () => curSpd,
      getPitch: () => curPt,
      async synthesize() { cueSynthCount += 1; return { audio: Buffer.from('RIFF0000WAVE') }; },
    };
    const fakeCodec = { async encodeAudioToOpus() { return [Buffer.from([1, 2])]; } };
    const cue = createThinkingCueController({ speechProvider: fakeCueSpeech, audioCodec: fakeCodec, enabled: true, delayMs: 500 });
    await cue.warmUp();
    const afterFirst = cueSynthCount;
    await cue.warmUp();
    assert.equal(cueSynthCount, afterFirst, 'same speed/pitch hits thinkingCue cache');
    curSpd = 1.3;
    curPt = 4;
    await cue.warmUp();
    assert.ok(cueSynthCount > afterFirst, 'changing speed/pitch invalidates thinkingCue cache key');

    // 5. Gateway persists speed & pitch via sessionStateFile and syncs via hubDeviceSync
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-speed-pitch-'));
    const stateFile = path.join(tmpDir, 'session-state.json');
    try {
      const makeProv = () => createSpeechProvider({ provider: 'hub', hubUrl: 'https://hub.example.test', hostToken: 'ht_sp' });
      const gw1 = createStackChanGateway({
        host: '127.0.0.1', port: 0, sessionStateFile: stateFile, speechProvider: makeProv(),
        lanPresenceProbe: false, onnxVoiceprint: false, logger: { info() {}, warn() {}, error() {} },
      });
      assert.equal(gw1.setSpeechProvider('', { asrProvider: 'volcengine', ttsProvider: 'volcengine', speed: 1.4, pitch: -5 }).ok, true);
      assert.equal(gw1.getStatus().speechSpeed, 1.4);
      assert.equal(gw1.getStatus().speechPitch, -5);

      const gw2 = createStackChanGateway({
        host: '127.0.0.1', port: 0, sessionStateFile: stateFile, speechProvider: makeProv(),
        lanPresenceProbe: false, onnxVoiceprint: false, logger: { info() {}, warn() {}, error() {} },
      });
      assert.equal(gw2.getStatus().speechSpeed, 1.4);
      assert.equal(gw2.getStatus().speechPitch, -5);

      const hbBodies = [];
      const sync = createHubDeviceSync({
        hubUrl: 'https://hub.example.test', hostToken: 'ht_sp', deviceId: 'stackchan-test', gateway: gw2,
        fetchImpl: async (_url, init) => {
          hbBodies.push(JSON.parse(init.body));
          const cmds = hbBodies.length === 1
            ? [{ id: 'cmd_sp', action: 'set_speech_provider', payload: { speed: 1.15, pitch: 0 } }]
            : [];
          return makeJsonResponse(200, { ok: true, commands: cmds });
        },
        logger: { info() {}, warn() {}, error() {} },
      });
      await sync.beat();
      assert.equal(hbBodies[0].speechSpeed, 1.4);
      assert.equal(hbBodies[0].speechPitch, -5);
      assert.equal(gw2.getStatus().speechSpeed, 1.15);
      assert.equal(gw2.getStatus().speechPitch, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

