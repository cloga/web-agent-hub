import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { createE2eTelemetryStore, recordGatewayE2eTurn } from '../src/e2eTelemetry.mjs';
import {
  isLikelyBackgroundNoiseTranscript,
  resolveTelemetryPresetKey,
  resolveTurnExecutionOptions,
} from '../src/speedPresets.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { parseBenchArgs, runBenchmark } from '../scripts/bench-speed-presets.mjs';

test('fast and balanced map none before dispatch and E2E prefers reply evidence over the preset', () => {
  for (const speedPreset of ['fast', 'balanced']) {
    const computeBinding = { model: 'github-copilot/gemini-4-neon', speedPreset, reasoningEffort: 'none' };
    const opts = resolveTurnExecutionOptions({ computeBinding });
    assert.equal(opts.reasoningEffort, 'low');
    assert.equal(opts.adaptiveEscalation.baseEffort, 'low');
    assert.equal(resolveTurnExecutionOptions({ computeBinding: { ...computeBinding, model: 'deepseek-flash' } }).reasoningEffort, 'none');
    for (const [message, expected] of [
      [{ reasoningMeta: { configuredEffort: 'medium', requestedEffort: 'none' } }, 'medium'],
      [{ turnTelemetry: { effectiveEffort: 'high', configuredEffort: 'low' } }, 'high'],
      [{ reasoningMeta: { effortFallback: true, requestedEffort: 'none' } }, 'auto'],
      [{ reasoningMeta: { responseEvidence: { source: 'primary-assistant-response', effort: 'high' }, effectiveEffort: 'low' } }, 'high'],
      [{}, 'low'],
    ]) {
      const { lastTurn, record } = recordGatewayE2eTurn(null, { computeBinding, reasoningEffort: 'none', reply: { message } });
      assert.equal(lastTurn.reasoningEffort, expected);
      assert.equal(record.reasoningEffort, expected);
    }
  }
});

test('voice previews respect brief/locked/ambient turns and mark max without changing the baseline', () => {
  const binding = { speedPreset: 'fast', model: 'gemini-4-carbon', reasoningEffort: 'none' };
  const preview = (transcript, opts) => resolveTurnExecutionOptions({ computeBinding: binding, transcript, ...opts });
  assert.equal(preview('设计分布式系统架构').adaptiveEscalation.automatic, true);
  const max = preview('全力思考', { maxModel: 'custom/max' });
  assert.equal(max.reasoningEffort, 'max');
  assert.equal(max.model, 'custom/max');
  assert.equal(max.adaptiveEscalation.baseModel, binding.model);
  assert.equal(max.adaptiveEscalation.baseEffort, 'low');
  assert.equal(preview('简单说，认真想想').deepEscalated, false);
  assert.equal(preview('max reasoning', { unsafeAudio: true }).deepEscalated, false);
  assert.equal(preview('max reasoning', { env: { STACKCHAN_ADAPTIVE_MODEL_ESCALATION: 'off' } }).deepEscalated, false);
  assert.equal(preview('认真想想', { computeBinding: { ...binding, reasoningEffort: 'low' } }).reasoningEffort, 'low');
});

test('Hub receives ASR separately from preview; only redacted confirmed routing reaches JSONL', async (t) => {
  const transcript = '最强模式';
  let wire;
  const client = createHubClient({ hubUrl: 'https://example.invalid', hostToken: 'test', deviceId: 'unit',
    fetchImpl: async (_, opts) => {
      wire = JSON.parse(opts.body);
      return new Response(JSON.stringify({ turnId: 't_unit' }));
    } });
  const opts = resolveTurnExecutionOptions({ computeBinding: { speedPreset: 'fast', model: 'gemini-4-carbon' }, transcript });
  await client.sendTurn('s_unit', { ...opts, rawUserUtterance: transcript, prompt: 'wrapper', voiceprintAttestation: { multiSpeaker: false } });
  assert.equal(wire.rawUserUtterance, transcript);
  assert.equal(wire.voiceprintAttestation.multiSpeaker, false);
  assert.equal(wire.model, 'gemini-4-carbon');
  assert.equal(wire.reasoningEffort, 'low');
  assert.equal(wire.adaptiveEscalation.baseModel, 'gemini-4-carbon');
  for (const mode of ['auto', 'off']) {
    const deep = resolveTurnExecutionOptions({ computeBinding: { model: 'fast', deepModel: 'custom/deep',
      speedPreset: 'deep', adaptiveModelEscalation: mode }, transcript: 'hello' });
    await client.sendTurn('s_unit', { ...deep, prompt: 'wrapper' });
    assert.equal(wire.model, 'custom/deep');
    assert.equal(wire.reasoningEffort, 'high');
    await client.sendTurn('s_unit', { prompt: 'wrapper', model: 'bound', reasoningEffort: 'medium',
      adaptiveEscalation: { voice: true, mode } });
    assert.equal(wire.model, 'bound');
    assert.equal(wire.reasoningEffort, 'medium');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-route-'));
  const logFile = path.join(dir, 'turns.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createE2eTelemetryStore({ logFile });
  for (const [mode, ttfaMs] of [['base', 100], ['automatic', 300], ['manual_upgrade', 400]]) {
    store.record({ ok: true, ttfaMs, escalationMeta: { mode, triggered: mode !== 'base', rawUserUtterance: transcript,
      fromModel: transcript, toModel: 'gpt-6.2-sol', costTier: 'elevated', classifierMs: 0.03 } });
  }
  assert.doesNotMatch(fs.readFileSync(logFile, 'utf8'), /最强模式|rawUserUtterance/);
  const summary = store.getSummary().escalation;
  assert.equal(summary.automatic, 1);
  assert.equal(summary.manual, 1);
  assert.equal(summary.hitRate, 2 / 3);
  assert.equal(summary.baseTtfaMs.p50, 100);
  assert.equal(summary.escalatedTtfaMs.p50, 300);
});

test('fast billing intents allow tools without leaving readonly mode', () => {
  const fast = (transcript) => resolveTurnExecutionOptions({ computeBinding: { speedPreset: 'fast' }, transcript });
  for (const input of ['Azure 上月花了多少钱', '火山引擎的费用', '账单', '花费', '花销', '开销', '成本', '扣费', 'cloud cost', 'BILLING']) {
    const options = fast(input);
    assert.equal(options.toolEscaped, true, input);
    assert.equal(options.executionMode, 'readonly');
  }
  assert.equal(fast('costume').toolEscaped, false);
});

function connectDevice(port, deviceId = 'noise-test-dev') {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const msgs = [];
    let upgraded = false;
    let buf = Buffer.alloc(0);

    const parseFrames = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1) {
          const parsed = JSON.parse(payload.toString('utf8'));
          msgs.push(parsed);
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
        '', '',
      ].join('\r\n'));
    });
    socket.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        upgraded = true;
        buf = buf.subarray(end + 4);
        resolve({
          sendJson(obj) { socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true })); },
          sendBinary(b) { socket.write(encodeWsFrame(0x2, b, { masked: true })); },
          waitForJson(pred, timeoutMs = 5000) {
            const hit = msgs.find(pred);
            if (hit) return Promise.resolve(hit);
            return new Promise((res, rej) => {
              const t = setTimeout(() => { emitter.off('json', onMsg); rej(new Error('timeout')); }, timeoutMs);
              const onMsg = (m) => { if (pred(m)) { clearTimeout(t); emitter.off('json', onMsg); res(m); } };
              emitter.on('json', onMsg);
            });
          },
          close() { socket.destroy(); },
        });
      }
      parseFrames();
    });
    socket.on('error', reject);
  });
}

test('isLikelyBackgroundNoiseTranscript drops single Latin letters and punctuation while preserving CJK, digits, and words', () => {
  for (const noise of ['', '   ', '.', '...', '。', '?!', 'I.', 'a', 'o', 'A!', 'Ａ']) {
    assert.equal(isLikelyBackgroundNoiseTranscript(noise), true, `expected noise: ${JSON.stringify(noise)}`);
  }
  for (const speech of ['好', '嗯', '救', '1', '9', 'ok', 'hi', '你好', '今天天气怎么样']) {
    assert.equal(isLikelyBackgroundNoiseTranscript(speech), false, `expected valid speech: ${JSON.stringify(speech)}`);
  }
  assert.equal(resolveTelemetryPresetKey('fast'), 'fast');
  assert.equal(resolveTelemetryPresetKey({ effectivePreset: 'deep' }), 'deep');
  assert.equal(resolveTelemetryPresetKey({ speedPreset: '' }), 'custom');
  assert.equal(resolveTelemetryPresetKey('unknown'), 'custom');
});

test('e2eTelemetry aggregates byPreset P50/P90 series and exposes speedPreset/executionMode/reasoningEffort on lastTurn', () => {
  const store = createE2eTelemetryStore();
  let now = 1_700_000_000_000;
  const nowImpl = () => now;

  const fastRes = recordGatewayE2eTurn(store, {
    turnStartedAt: now - 900,
    sttMs: 200,
    wavLen: 16_044,
    transcript: '今天几点',
    computeBinding: { model: 'deepseek-flash', speedPreset: 'fast' },
    speedPreset: 'fast',
    executionMode: 'no_tools',
    reasoningEffort: 'none',
    reply: { content: '下午三点。', message: { effectiveModel: 'deepseek-flash' } },
    completed: true,
    turnMetrics: { firstAudioAt: now - 300, agentTtftMs: 240, agentTotalMs: 500, ttsFirstMs: 160, ttsTotalMs: 320, streamed: true, spokenSentences: 1 },
    nowImpl,
  });
  assert.equal(fastRes.lastTurn.speedPreset, 'fast');
  assert.equal(fastRes.lastTurn.executionMode, 'no_tools');
  assert.equal(fastRes.lastTurn.reasoningEffort, 'none');

  now += 5000;
  recordGatewayE2eTurn(store, {
    turnStartedAt: now - 2100,
    sttMs: 220,
    wavLen: 16_044,
    transcript: '帮我认真分析一下这个架构',
    computeBinding: { model: 'deepseek-v4', speedPreset: 'deep' },
    speedPreset: 'deep',
    executionMode: 'readonly',
    reasoningEffort: 'high',
    reply: { content: '建议分三层解耦。', message: { effectiveModel: 'deepseek-v4' } },
    completed: true,
    turnMetrics: { firstAudioAt: now - 700, agentTtftMs: 920, agentTotalMs: 1400, ttsFirstMs: 210, ttsTotalMs: 500, streamed: true, spokenSentences: 1 },
    nowImpl,
  });

  now += 5000;
  recordGatewayE2eTurn(store, {
    turnStartedAt: now - 1500,
    sttMs: 210,
    wavLen: 16_044,
    transcript: '自定义配置测试',
    computeBinding: { model: 'deepseek-v4', speedPreset: '' },
    executionMode: 'readonly',
    reasoningEffort: 'low',
    reply: { content: '收到。', message: { effectiveModel: 'deepseek-v4' } },
    completed: true,
    turnMetrics: { firstAudioAt: now - 500, agentTtftMs: 410, agentTotalMs: 800, ttsFirstMs: 190, ttsTotalMs: 400, streamed: true, spokenSentences: 1 },
    nowImpl,
  });

  const summary = store.getSummary();
  assert.equal(summary.total, 3);
  assert.equal(summary.byPreset.fast.total, 1);
  assert.equal(summary.byPreset.fast.ttfaMs.p50, 600);
  assert.equal(summary.byPreset.fast.agentTtftMs.p50, 240);
  assert.equal(summary.byPreset.deep.total, 1);
  assert.equal(summary.byPreset.deep.ttfaMs.p50, 1400);
  assert.equal(summary.byPreset.custom.total, 1);
  assert.equal(summary.byPreset.custom.totalMs.p50, 1500);
  assert.equal(summary.recent[0].speedPreset, 'custom');
  assert.equal(summary.recent[2].speedPreset, 'fast');
});

test('gateway drops ASR background-noise hallucinations without invoking Agent and increments telemetry.noiseFiltered', async () => {
  let agentCalls = 0;
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_noise_test',
    hubClient: {
      async sendTurn() {
        agentCalls += 1;
        return { turnId: `t_${agentCalls}` };
      },
      async subscribeTurnDeltas() {
        return { close() {}, isConnected: () => false, getWakeSeq: () => 0, onWake: () => () => {} };
      },
      async waitForTurnReply() {
        return { status: 'completed', content: 'ok' };
      },
    },
    speechProvider: {
      configured: true,
      getProvider: () => 'mock',
      getAsrProvider: () => 'mock',
      getTtsProvider: () => 'mock',
      getLastAsrProvider: () => 'mock',
      getLastTtsProvider: () => 'mock',
      getVoice: () => 'mock',
      async transcribe() { return { text: 'I.', provider: 'mock' }; },
      async synthesize() { return { audio: Buffer.from('OggS'), provider: 'mock' }; },
    },
    audioCodec: {
      async decodeOpusToPcm16(chunks) { return Buffer.concat(chunks); },
      async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x01])]; },
    },
    lanPresenceProbe: false,
    streamingAsr: false,
    downlinkPacing: false,
    audioFrontendConfig: { denoiseEnabled: false, sileroVadEnabled: false },
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });

  const addr = await gateway.start();
  const dev = await connectDevice(addr.port);
  try {
    dev.sendJson({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1, frame_duration: 60 } });
    await dev.waitForJson((m) => m.type === 'hello');

    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.alloc(3200, 0x11));
    dev.sendJson({ type: 'listen', state: 'stop' });

    await dev.waitForJson((m) => m.type === 'stt' && m.text === 'I.');
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(agentCalls, 0, 'Noise hallucination must not invoke hubClient.sendTurn');
    const st = gateway.getStatus();
    assert.equal(st.telemetry.noiseFiltered, 1);
    assert.equal(st.lastDiagnostics.lastNoiseDroppedText, 'I.');
    assert.ok(st.lastDiagnostics.lastNoiseDroppedAt);
  } finally {
    dev.close();
    await gateway.stop();
  }
});

test('bench-speed-presets --self-test executes full fast/balanced/deep loopback and emits markdown summary', async () => {
  const parsed = parseBenchArgs(['--self-test', '--presets', 'fast,balanced,deep', '--runs', '1']);
  assert.equal(parsed.selfTest, true);
  assert.deepEqual(parsed.presets, ['fast', 'balanced', 'deep']);
  assert.equal(parsed.runs, 1);

  const result = await runBenchmark(parsed);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'self-test');
  assert.equal(result.rows.length, 3);
  assert.equal(result.rows[0].preset, 'fast');
  assert.equal(result.rows[0].executionMode, 'readonly');
  assert.equal(result.rows[0].reasoningEffort, 'none');
  assert.equal(result.rows[1].preset, 'balanced');
  assert.equal(result.rows[1].executionMode, 'readonly');
  assert.equal(result.rows[1].reasoningEffort, 'none');
  assert.equal(result.rows[2].preset, 'deep');
  assert.equal(result.rows[2].executionMode, 'readonly');
  assert.equal(result.rows[2].reasoningEffort, 'high');
  assert.ok(result.markdown.includes('| fast | readonly | none |'));
  assert.ok(result.markdown.includes('| deep | readonly | high |'));
});

test('bench-speed-presets isolates host STACKCHAN_* env vars and sizes e2eTelemetry beyond 100 turns', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-iso-'));
  const e2eLog = path.join(tmpDir, 'prod-e2e.jsonl');
  const asrLog = path.join(tmpDir, 'prod-asr.jsonl');
  const vpPath = path.join(tmpDir, 'voiceprints.json');
  const saved = {
    STACKCHAN_E2E_TELEMETRY_FILE: process.env.STACKCHAN_E2E_TELEMETRY_FILE,
    STACKCHAN_ASR_TELEMETRY_FILE: process.env.STACKCHAN_ASR_TELEMETRY_FILE,
    STACKCHAN_THINKING_CUE: process.env.STACKCHAN_THINKING_CUE,
    STACKCHAN_SPEAKER_GATE: process.env.STACKCHAN_SPEAKER_GATE,
    STACKCHAN_VOICEPRINT_PATH: process.env.STACKCHAN_VOICEPRINT_PATH,
  };
  process.env.STACKCHAN_E2E_TELEMETRY_FILE = e2eLog;
  process.env.STACKCHAN_ASR_TELEMETRY_FILE = asrLog;
  process.env.STACKCHAN_THINKING_CUE = 'true';
  process.env.STACKCHAN_SPEAKER_GATE = 'enrolled_only';
  process.env.STACKCHAN_VOICEPRINT_PATH = vpPath;
  try {
    const res = await runBenchmark(parseBenchArgs(['--self-test', '--presets', 'fast,balanced,deep', '--runs', '35']));
    assert.equal(res.ok, true);
    assert.equal(res.summary.total, 105);
    assert.equal(res.summary.byPreset.fast.total, 35);
    assert.equal(res.summary.byPreset.balanced.total, 35);
    assert.equal(res.summary.byPreset.deep.total, 35);
    assert.equal(fs.existsSync(e2eLog), false, 'benchmark must not write to host STACKCHAN_E2E_TELEMETRY_FILE');
    assert.equal(fs.existsSync(asrLog), false, 'benchmark must not write to host STACKCHAN_ASR_TELEMETRY_FILE');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
