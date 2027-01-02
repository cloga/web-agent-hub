import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createAudioFrontend } from '../src/audioFrontend.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { buildAzureWsTextMessage, createStreamingAsrManager } from '../src/streamingAsr.mjs';
import { createFakeVolcWebSocketClass, flushMicrotasks } from './fakeAsrSocket.mjs';

const transcript = '请说一句测试回复';
const quietLogger = { info() {}, log() {}, warn() {}, error() {} };

async function waitUntil(predicate, description) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await delay(10);
  }
}

function fakeProviderWebSocket(backend, sentAudio, onFinish) {
  return class extends EventTarget {
    static OPEN = 1;
    readyState = 0;

    constructor() {
      super();
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }

    reply(data) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }

    send(frame) {
      if (backend === 'azure') {
        if (!Buffer.isBuffer(frame)) return;
        const pcm = frame.subarray(2 + frame.readUInt16BE(0));
        if (pcm.toString('ascii', 0, 4) === 'RIFF') return;
        if (pcm.length) sentAudio.push(pcm);
        else {
          onFinish();
          this.reply(buildAzureWsTextMessage({ Path: 'speech.phrase' }, JSON.stringify({ RecognitionStatus: 'Success', DisplayText: transcript })));
          this.reply(buildAzureWsTextMessage({ Path: 'turn.end' }));
        }
      } else {
        const payload = JSON.parse(frame);
        if (payload.type === 'session.create') {
          assert.equal(payload.extension.request.noise_suppression, 0, 'avoid double suppression with neural PCM');
          this.reply(JSON.stringify({ type: 'session.created' }));
        } else if (payload.type === 'input_audio_buffer.append') {
          sentAudio.push(Buffer.from(payload.audio, 'base64'));
        } else if (payload.type === 'session.close') {
          onFinish();
          this.reply(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript }));
          this.reply(JSON.stringify({ type: 'session.closed' }));
        }
      }
    }

    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  };
}

test('Volcengine suppression respects explicit overrides and retains the cloud default without a local model', async () => {
  for (const [enabled, env, expected] of [
    [false, {}, 1], [true, {}, 0], [true, { VOLCENGINE_ASR_NOISE_SUPPRESSION: '1' }, 1],
    [true, { STACKCHAN_VOLCENGINE_ASR_NOISE_SUPPRESSION: 'omit', VOLCENGINE_ASR_NOISE_SUPPRESSION: '1' }, undefined],
  ]) {
    const { FakeWebSocket, instances } = createFakeVolcWebSocketClass();
    const frontend = createAudioFrontend({
      denoiseEnabled: enabled, denoiseModelPath: import.meta.filename, sileroVadEnabled: false,
      loader: () => ({ OfflineSpeechDenoiser: class {} }),
    });
    const manager = createStreamingAsrManager({
      speechProvider: { configured: true, getAsrProvider: () => 'volcengine' },
      volcengineConfig: loadConfigFromEnv({ ...env, STACKCHAN_VOLCENGINE_ASR_API_KEY: 'fixture' }).volcengineAsr,
      WebSocketImpl: FakeWebSocket, createStreamingDenoiseSession: frontend.createStreamingDenoiseSession,
    });
    const session = manager.startSession({ audioSampleRate: 16000, audioChannels: 1 });
    await flushMicrotasks();
    instances[0].open();
    assert.equal(instances[0].sent[0].extension.request.noise_suppression, expected);
    session.abort();
  }
});

for (const backend of ['azure', 'volcengine']) {
  test(`${backend} streams neural PCM during capture and reports the actual work through /health`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-stream-denoise-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const modelType = backend === 'azure' ? 'gtcrn' : 'dpdfnet';
    const model = path.join(dir, `${modelType}.onnx`);
    fs.writeFileSync(model, 'mock model');
    let clock = 0;
    let finishes = 0;
    let offlineCalls = 0;
    const native = backend === 'azure';
    const frontend = createAudioFrontend({
      denoiseModelPath: model, sileroVadEnabled: false, highpassHz: 0, denoiseNow: () => clock,
      loader: () => ({
        OfflineSpeechDenoiser: class {
          run({ samples, sampleRate }) {
            offlineCalls += 1;
            clock += 6;
            const wholeHops = samples.length - samples.length % 256;
            const output = samples.subarray(0, wholeHops).map((sample) => sample / 2);
            output.fill(0, Math.max(0, output.length - 1024)); // Offline DPDFNet's aligned zero-fill tail.
            return { samples: output, sampleRate };
          }
        },
        ...(native ? { OnlineSpeechDenoiser: class {
          sampleRate = 16000;
          frameShiftInSamples = 256;
          tail = [];
          run({ samples, sampleRate }) {
            clock += 6;
            const offered = Float32Array.from([...this.tail, ...samples.map((sample) => sample / 2)]);
            const outputLength = offered.length - this.frameShiftInSamples;
            this.tail = offered.slice(outputLength);
            return { samples: offered.slice(0, outputLength), sampleRate };
          }
          flush() { clock += 2; return { samples: this.tail, sampleRate: 16000 }; }
          reset() { this.tail = []; }
        } } : {}),
      }),
    });
    const sentAudio = [];
    const gateway = createStackChanGateway({
      port: 0, host: '127.0.0.1', defaultSessionId: 'denoise-fixture',
      streamingAsr: true, streamingAsrWebSocketImpl: fakeProviderWebSocket(backend, sentAudio, () => { finishes += 1; }),
      volcengineAsr: backend === 'volcengine' ? { apiKey: 'test-key' } : null,
      speechProvider: {
        configured: true, getAsrProvider: () => backend, getVoice: () => '',
        issueToken: async () => ({ token: 'test-token', region: 'eastus' }),
        async transcribe() { assert.fail('successful streaming must not invoke REST'); },
        async synthesize() { return { audio: Buffer.from('OggS'), provider: 'test' }; },
      },
      hubClient: {
        async sendTurn() { return { turnId: 'test-turn' }; },
        async waitForTurnReply() { return { status: 'completed', content: '测试完成。' }; },
      },
      audioFrontend: frontend,
      audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0xf8, 1])]; } },
      asrTelemetryFile: '', e2eTelemetryFile: '', turnTraceFile: '', voiceprintStorePath: '',
      onnxVoiceprint: false, lanPresenceProbe: false, captureCameraOnListen: false,
      downlinkPacing: false, continuationCapture: false, logger: quietLogger,
    });
    const address = await gateway.start();
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws?deviceId=stream-denoise-fixture`);
    t.after(async () => { ws.close(); await gateway.stop(); });
    await once(ws, 'open');
    const hello = once(ws, 'message');
    ws.send(JSON.stringify({ type: 'hello', version: 1, audio_params: { format: 'pcm', sample_rate: 16000, channels: 1, frame_duration: 60 } }));
    await hello;
    ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
    const frame = Buffer.alloc(1920);
    for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(2000, i);
    for (let i = 0; i < 8; i += 1) ws.send(frame);
    await waitUntil(() => sentAudio.length === 2, 'both audio batches should go upstream before listen.stop');
    const expected = Buffer.alloc(frame.length * 8);
    for (let i = 0; i < expected.length; i += 2) expected.writeInt16LE(1000, i);
    assert.deepEqual(Buffer.concat(sentAudio), expected.subarray(0, expected.length - (native ? 512 : 0)));

    ws.send(JSON.stringify({ type: 'listen', state: 'stop' }));
    await waitUntil(() => gateway.getStatus().e2eTelemetry.lastTurn, 'turn must complete and emit E2E telemetry');
    assert.equal(finishes, 1);
    assert.deepEqual(Buffer.concat(sentAudio), expected, 'flush any online tail before signaling end of audio');
    assert.equal(offlineCalls, native ? 0 : 2, 'no duplicate whole-WAV inference after stop');
    const health = await (await fetch(`http://127.0.0.1:${address.port}/health`)).json();
    const mode = native ? 'online' : 'offline-overlap';
    assert.equal(health.audioFrontend.streamingDenoiseMode, mode);
    if (backend === 'volcengine') assert.equal(health.asrTelemetry.lastAsr.noiseSuppression, 0);
    const metrics = [native ? 14 : 12, 2, `sherpa-onnx-${modelType}`, true, mode, ''];
    const diag = health.lastDiagnostics;
    assert.deepEqual([diag.lastDenoiseMs, diag.lastDenoiseChunks, diag.lastDenoiseBackend, diag.lastDenoiseApplied, diag.lastDenoiseMode, diag.lastDenoiseDegraded], metrics);
    for (const record of [health.asrTelemetry.lastAsr, health.e2eTelemetry.lastTurn]) {
      assert.deepEqual([record.denoiseMs, record.denoiseChunks, record.denoiseBackend, record.denoiseApplied, record.denoiseMode, record.denoiseDegraded], metrics);
    }
  });
}
