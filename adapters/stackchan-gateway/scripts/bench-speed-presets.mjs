#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

import { createStackChanGateway } from '../src/gateway.mjs';
import { createE2eTelemetryStore } from '../src/e2eTelemetry.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { createSpeechProvider } from '../src/speech.mjs';
import {
  SPEED_PRESETS,
  normalizeSpeedPreset,
  resolveTurnExecutionOptions,
} from '../src/speedPresets.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

const SPEED_PRESET_IDS = Object.freeze(['fast', 'balanced', 'deep']);
const DEFAULT_PROMPT = '请用一句话简洁回答：现在适合喝水吗？';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseBenchArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    hubUrl: env.HUB_URL || '',
    hostToken: env.HUB_HOST_TOKEN || '',
    cookie: env.HUB_COOKIE || '',
    sessionId: '',
    hostId: '',
    model: '',
    presets: [...SPEED_PRESET_IDS],
    runs: 2,
    prompt: DEFAULT_PROMPT,
    skipSpeech: false,
    selfTest: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--hub-url':
        opts.hubUrl = next();
        break;
      case '--host-token':
        opts.hostToken = next();
        break;
      case '--cookie':
        opts.cookie = next();
        break;
      case '--session-id':
        opts.sessionId = next();
        break;
      case '--host-id':
        opts.hostId = next();
        break;
      case '--model':
        opts.model = next();
        break;
      case '--presets': {
        const list = next()
          .split(',')
          .map((s) => normalizeSpeedPreset(s))
          .filter(Boolean);
        if (list.length === 0) {
          throw new Error(`Invalid --presets value. Expected comma-separated subset of: ${SPEED_PRESET_IDS.join(',')}`);
        }
        opts.presets = Array.from(new Set(list));
        break;
      }
      case '--runs': {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 1 || n > 50) {
          throw new Error('--runs must be an integer between 1 and 50.');
        }
        opts.runs = n;
        break;
      }
      case '--prompt':
        opts.prompt = next();
        break;
      case '--skip-speech':
        opts.skipSpeech = true;
        break;
      case '--self-test':
        opts.selfTest = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function connectLocalDevice({ port, path = '/ws', deviceId = 'bench-stackchan' }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);

    const parseServerFrames = () => {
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
        } else if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, payload, { masked: true }));
        }
      }
    };

    socket.on('connect', () => {
      const headers = [
        `GET ${path}?deviceId=${encodeURIComponent(deviceId)} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
      ];
      socket.write(`${headers.join('\r\n')}\r\n\r\n`);
    });

    socket.on('data', (chunk) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const headerEnd = recvBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerText = recvBuf.subarray(0, headerEnd).toString('utf8');
        if (!headerText.startsWith('HTTP/1.1 101')) {
          socket.destroy();
          reject(new Error(`WebSocket upgrade failed: ${headerText.split('\r\n')[0]}`));
          return;
        }
        upgraded = true;
        recvBuf = recvBuf.subarray(headerEnd + 4);
        resolve({
          sendJson(obj) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
          },
          sendBinary(buf) {
            socket.write(encodeWsFrame(0x2, buf, { masked: true }));
          },
          clearMessages() {
            textMessages.length = 0;
          },
          waitForJson(predicate, timeoutMs = 60_000) {
            const existing = textMessages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                emitter.off('json', onMsg);
                rej(new Error(`Timed out after ${timeoutMs}ms waiting for gateway message`));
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
            socket.destroy();
          },
        });
      }
      parseServerFrames();
    });

    socket.on('error', reject);
  });
}

async function waitForTurnCount(gateway, expectedTurns, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((gateway.getStatus().telemetry?.turns || 0) >= expectedTurns) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for telemetry.turns >= ${expectedTurns}`);
}

function fmtMetric(series) {
  if (!series || series.p50 === null || series.p50 === undefined) return '-';
  return `${series.p50}`;
}

export function buildComparisonRows({ presets, byPreset, toolPolicy = 'safe_readonly', prompt = DEFAULT_PROMPT }) {
  return presets.map((presetId) => {
    const cfg = SPEED_PRESETS[presetId];
    const bucket = byPreset?.[presetId] || null;
    const resolved = resolveTurnExecutionOptions({
      computeBinding: { speedPreset: presetId, toolPolicy },
      transcript: prompt,
    });
    return {
      preset: presetId,
      label: cfg?.label || presetId,
      executionMode: resolved.executionMode,
      reasoningEffort: resolved.reasoningEffort || '',
      total: bucket?.total ?? 0,
      ok: bucket?.ok ?? 0,
      sttMs: bucket?.sttMs ?? { count: 0, p50: null, p90: null, avg: null },
      agentTtftMs: bucket?.agentTtftMs ?? { count: 0, p50: null, p90: null, avg: null },
      agentTotalMs: bucket?.agentTotalMs ?? { count: 0, p50: null, p90: null, avg: null },
      ttsFirstMs: bucket?.ttsFirstMs ?? { count: 0, p50: null, p90: null, avg: null },
      ttfaMs: bucket?.ttfaMs ?? { count: 0, p50: null, p90: null, avg: null },
      totalMs: bucket?.totalMs ?? { count: 0, p50: null, p90: null, avg: null },
    };
  });
}

export function formatMarkdownTable(rows) {
  const header = '| preset | executionMode | reasoningEffort | sttMs | agentTtftMs | agentTotalMs | ttsFirstMs | ttfaMs | totalMs |';
  const sep = '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |';
  const body = rows.map((r) => [
    `| ${r.preset}`,
    r.executionMode,
    r.reasoningEffort || '-',
    fmtMetric(r.sttMs),
    fmtMetric(r.agentTtftMs),
    fmtMetric(r.agentTotalMs),
    fmtMetric(r.ttsFirstMs),
    fmtMetric(r.ttfaMs),
    `${fmtMetric(r.totalMs)} |`,
  ].join(' | '));
  return [header, sep, ...body].join('\n');
}

function createSelfTestHarness({ prompt, model }) {
  const profiles = {
    fast: { sttDelayMs: 6, ttftDelayMs: 12, tailDelayMs: 8, ttsDelayMs: 8 },
    balanced: { sttDelayMs: 6, ttftDelayMs: 30, tailDelayMs: 16, ttsDelayMs: 8 },
    deep: { sttDelayMs: 6, ttftDelayMs: 60, tailDelayMs: 24, ttsDelayMs: 8 },
  };
  let activePreset = 'balanced';
  let seq = 0;
  const turnMeta = new Map();
  const dispatchedTurns = [];

  const speechProvider = {
    configured: true,
    getProvider: () => 'mock',
    getAsrProvider: () => 'mock-asr',
    getTtsProvider: () => 'mock-tts',
    getLastAsrProvider: () => 'mock-asr',
    getLastTtsProvider: () => 'mock-tts',
    getVoice: () => 'mock-voice',
    async transcribe() {
      await sleep(profiles[activePreset]?.sttDelayMs ?? 6);
      return { text: prompt, provider: 'mock-asr' };
    },
    async synthesize(text) {
      await sleep(profiles[activePreset]?.ttsDelayMs ?? 8);
      return { audio: Buffer.from(`OggS:${text.slice(0, 16)}`), provider: 'mock-tts' };
    },
  };

  const audioCodec = {
    async decodeOpusToPcm16(chunks) {
      return Buffer.concat(chunks);
    },
    async encodeAudioToOpus() {
      return [Buffer.from([0xf8, 0x01, 0x02]), Buffer.from([0xf8, 0x03, 0x04])];
    },
  };

  const hubClient = {
    async sendTurn(sessionId, opts = {}) {
      seq += 1;
      const turnId = `t_bench_${seq}`;
      const presetForTurn = activePreset;
      const prof = profiles[presetForTurn] || profiles.balanced;
      dispatchedTurns.push({ sessionId, turnId, preset: presetForTurn, ...opts });
      const s1 = `好的，当前为${SPEED_PRESETS[presetForTurn]?.label || presetForTurn}。`;
      const s2 = '现在非常适宜喝一杯温水。';
      const content = `${s1}${s2}`;
      const entry = {
        turnId,
        prof,
        s1,
        s2,
        content,
        model: opts.model || model || 'mock-model',
        donePromise: null,
      };
      turnMeta.set(turnId, entry);
      return { turnId };
    },
    async subscribeTurnDeltas(_sessionId, turnId, { onDelta, onTerminalHint } = {}) {
      const entry = turnMeta.get(turnId);
      let closed = false;
      const wakeListeners = new Set();
      let wakeSeq = 0;
      const run = async () => {
        if (!entry) return;
        await sleep(entry.prof.ttftDelayMs);
        if (closed) return;
        onDelta?.({ delta: entry.s1, textEpoch: 0, textEnd: entry.s1.length });
        await sleep(entry.prof.tailDelayMs);
        if (closed) return;
        onDelta?.({ delta: entry.s2, textEpoch: 0, textEnd: entry.content.length });
        onTerminalHint?.({ type: 'turn.done', turnId });
        wakeSeq += 1;
        for (const fn of Array.from(wakeListeners)) fn('turn.done');
      };
      entry.donePromise = run();
      return {
        close() { closed = true; wakeListeners.clear(); },
        isConnected: () => !closed,
        getWakeSeq: () => wakeSeq,
        onWake(fn) {
          wakeListeners.add(fn);
          return () => wakeListeners.delete(fn);
        },
      };
    },
    async waitForTurnReply(_sessionId, turnId) {
      const entry = turnMeta.get(turnId);
      if (entry?.donePromise) await entry.donePromise;
      return {
        status: 'completed',
        content: entry?.content || '已完成。',
        message: {
          effectiveModel: entry?.model || 'mock-model',
          reasoningMeta: { ttftMs: entry?.prof?.ttftDelayMs ?? 10 },
        },
      };
    },
  };

  return {
    speechProvider,
    audioCodec,
    hubClient,
    dispatchedTurns,
    setActivePreset(p) { activePreset = p; },
  };
}

export async function runBenchmark(opts) {
  const isSelfTest = Boolean(opts.selfTest);
  if (!isSelfTest) {
    if (!opts.hubUrl) throw new Error('--hub-url is required unless --self-test is set.');
    if (!opts.hostToken && !opts.cookie) throw new Error('--host-token or --cookie is required unless --self-test is set.');
    if (!opts.sessionId && !opts.hostId) throw new Error('--session-id or --host-id is required unless --self-test is set.');
  }

  let speechProvider;
  let audioCodec;
  let hubClient;
  let harness = null;

  if (isSelfTest) {
    harness = createSelfTestHarness({ prompt: opts.prompt, model: opts.model });
    ({ speechProvider, audioCodec, hubClient } = harness);
  } else {
    hubClient = createHubClient({
      hubUrl: opts.hubUrl,
      hostToken: opts.hostToken,
      cookie: opts.cookie,
    });
    if (opts.skipSpeech) {
      speechProvider = {
        configured: true,
        getProvider: () => 'skip',
        getAsrProvider: () => 'skip',
        getTtsProvider: () => 'skip',
        getLastAsrProvider: () => 'skip',
        getLastTtsProvider: () => 'skip',
        getVoice: () => '',
        async transcribe() { return { text: opts.prompt, provider: 'skip' }; },
        async synthesize() { return { audio: Buffer.from('OggS-skip'), provider: 'skip' }; },
      };
      audioCodec = {
        async decodeOpusToPcm16(chunks) { return Buffer.concat(chunks); },
        async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x01])]; },
      };
    } else {
      speechProvider = createSpeechProvider({
        provider: 'hub',
        hubUrl: opts.hubUrl,
        hostToken: opts.hostToken,
        cookie: opts.cookie,
      });
      audioCodec = null;
    }
  }

  const totalPlannedTurns = opts.presets.length * opts.runs;
  const e2eTelemetry = createE2eTelemetryStore({
    maxEntries: Math.max(100, totalPlannedTurns),
    logFile: '',
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    hubClient,
    speechProvider,
    ...(audioCodec ? { audioCodec } : {}),
    asrTelemetryFile: '',
    e2eTelemetryFile: '',
    e2eTelemetry,
    lanPresenceProbe: false,
    streamingAsr: false,
    downlinkPacing: false,
    thinkingCue: false,
    onnxVoiceprint: false,
    voiceprintStorePath: '',
    speakerGate: 'tag',
    autoGaze: false,
    visualGazeTracking: false,
    audioFrontendConfig: { denoiseEnabled: false, sileroVadEnabled: false },
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });

  const addr = await gateway.start();
  let dev = null;
  try {
    const bindRes = gateway.bindCompute({
      hostId: opts.hostId || (isSelfTest ? 'self-test-host' : ''),
      sessionId: opts.sessionId || (isSelfTest ? 's_bench_self_test' : ''),
      model: opts.model || (isSelfTest ? 'mock-model' : ''),
      toolPolicy: 'safe_readonly',
    });
    if (!bindRes.ok) throw new Error(`bindCompute failed: ${bindRes.error}`);

    dev = await connectLocalDevice({ port: addr.port, deviceId: 'bench-stackchan' });
    dev.sendJson({
      type: 'hello',
      version: 1,
      audio_params: { format: 'pcm', sample_rate: 16000, channels: 1, frame_duration: 60 },
    });
    await dev.waitForJson((m) => m.type === 'hello', 5000);

    const dummyPcm = Buffer.alloc(3200, 0x11);
    let expectedTurns = 0;

    for (const preset of opts.presets) {
      if (harness) harness.setActivePreset(preset);
      const presetRes = gateway.setSpeedPreset(preset);
      if (!presetRes?.ok) {
        throw new Error(`gateway.setSpeedPreset(${preset}) failed: ${presetRes?.error || 'unknown error'}`);
      }

      for (let runIdx = 0; runIdx < opts.runs; runIdx += 1) {
        dev.clearMessages();
        dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
        if (isSelfTest || opts.skipSpeech) {
          dev.sendBinary(dummyPcm);
          dev.sendJson({ type: 'listen', state: 'stop' });
        } else {
          dev.sendJson({ type: 'listen', state: 'stop', text: opts.prompt });
        }
        await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop', 120_000);
        expectedTurns += 1;
        await waitForTurnCount(gateway, expectedTurns, 15_000);
      }
    }

    const e2eRes = await fetch(`http://127.0.0.1:${addr.port}/control/telemetry/e2e?limit=${Math.max(20, expectedTurns)}`);
    const e2eJson = await e2eRes.json();
    const summary = e2eJson.summary;

    if (isSelfTest) {
      assert.equal(summary.total, opts.presets.length * opts.runs);
      assert.equal(summary.ok, opts.presets.length * opts.runs);
      for (const preset of opts.presets) {
        const bucket = summary.byPreset[preset];
        assert.ok(bucket, `Missing byPreset.${preset}`);
        assert.equal(bucket.total, opts.runs);
        assert.equal(bucket.ok, opts.runs);
        assert.notEqual(bucket.sttMs.p50, null);
        assert.notEqual(bucket.agentTtftMs.p50, null);
        assert.notEqual(bucket.agentTotalMs.p50, null);
        assert.notEqual(bucket.ttsFirstMs.p50, null);
        assert.notEqual(bucket.ttfaMs.p50, null);
        assert.notEqual(bucket.totalMs.p50, null);
      }
      for (const turn of harness.dispatchedTurns) {
        const expected = resolveTurnExecutionOptions({
          computeBinding: { speedPreset: turn.preset, toolPolicy: 'safe_readonly' },
          transcript: opts.prompt,
        });
        assert.equal(turn.executionMode, expected.executionMode);
        assert.equal(turn.reasoningEffort, expected.reasoningEffort);
      }
    }

    const rows = buildComparisonRows({
      presets: opts.presets,
      byPreset: summary.byPreset,
      toolPolicy: gateway.getStatus().computeBinding?.toolPolicy || 'safe_readonly',
      prompt: opts.prompt,
    });
    const markdown = formatMarkdownTable(rows);
    return {
      ok: true,
      mode: isSelfTest ? 'self-test' : (opts.skipSpeech ? 'live-skip-speech' : 'live'),
      presets: opts.presets,
      runs: opts.runs,
      rows,
      markdown,
      summary,
    };
  } finally {
    try { dev?.close(); } catch {}
    await gateway.stop();
  }
}

function printUsage() {
  console.log([
    'Usage: node adapters/stackchan-gateway/scripts/bench-speed-presets.mjs [options]',
    '',
    'Options:',
    '  --self-test              Run offline deterministic E2E benchmark & assertions',
    '  --hub-url <url>          Hub base URL (or HUB_URL env)',
    '  --host-token <token>     Hub host bearer token (or HUB_HOST_TOKEN env)',
    '  --cookie <cookie>        Hub session cookie (or HUB_COOKIE env)',
    '  --session-id <id>        Target Hub session ID',
    '  --host-id <id>           Target Hub host ID (auto-creates session if session-id omitted)',
    '  --model <id>             Optional model override for benchmark runs',
    '  --presets <list>         Comma-separated presets (default: fast,balanced,deep)',
    '  --runs <n>               Runs per preset (default: 2)',
    '  --prompt <text>          Prompt text for each turn',
    '  --skip-speech            Skip live ASR/TTS calls and benchmark Agent loop only',
    '  -h, --help               Show this help message',
  ].join('\n'));
}

async function main() {
  const opts = parseBenchArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    printUsage();
    return;
  }
  const result = await runBenchmark(opts);
  console.log(result.markdown);
  console.log('');
  console.log(JSON.stringify({
    ok: result.ok,
    mode: result.mode,
    presets: result.presets,
    runs: result.runs,
    rows: result.rows,
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[bench-speed-presets] ${err?.stack || err?.message || err}`);
    process.exitCode = 1;
  });
}
