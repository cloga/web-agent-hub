import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownlinkPacer } from '../src/audioCodec.mjs';
import { speakToDevice } from '../src/deviceSpeaker.mjs';
import { normalizeE2eTurnRecord, recordGatewayE2eTurn } from '../src/e2eTelemetry.mjs';
import { createPlaybackPauseTracker } from '../src/playbackPause.mjs';
import { createStreamingSpeaker, runStreamingTurnReply } from '../src/streamingSpeaker.mjs';

test('playout horizon includes queued frames even before another pace call', async () => {
  let now = 1_000;
  const pacer = createDownlinkPacer({ frameDurationMs: 60, nowImpl: () => now });
  await pacer.paceNext();
  await pacer.paceNext();
  now = 1_030;
  assert.equal(pacer.getPlayoutHorizonMs(), 1_120);
  assert.equal(pacer.getRemainingBufferMs(), 90);
  assert.equal(pacer.getRemainingBufferMs(1_250), 0);
});

test('playout water level masks send delays and attributes exposed silence without counting a boundary as a second stall', async () => {
  let now = 1_000;
  const pacer = createDownlinkPacer({ frameDurationMs: 60, nowImpl: () => now });
  const tracker = createPlaybackPauseTracker(pacer);
  const chunk = async (sent, enqueued, ready = sent) => {
    const active = tracker.startChunk(enqueued);
    now = sent;
    await pacer.paceNext();
    active.firstPacket(now, enqueued, ready);
    active.end();
  };
  await chunk(1_000, 900);
  await chunk(1_040, 930); // 20 ms of previous audio still buffered.
  await chunk(1_500, 1_320, 1_460);
  assert.deepEqual(tracker.getMetrics(), {
    sentenceFirstWaitMs: [100, 110, 180],
    interSentenceGapsMs: [0, 380],
    ttsSentenceFirstMaxMs: 180,
    ttsMaxInterSentenceGapMs: 380,
    ttsTotalInterSentenceGapMs: 380,
    interSentenceLlmWaitMaxMs: 200,
    interSentenceSynthWaitMaxMs: 140,
    ttsUnderruns: 0,
  });
  assert.equal(pacer.getStats().underruns, 1);
});

const text = [
  'This is the first long narration with enough text to keep a separate chunk.',
  'This is the second long narration with enough text to keep a separate chunk.',
  'This is the third long narration with enough text to keep a separate chunk.',
  'This is the fourth long narration with enough text to keep a separate chunk.',
].join(' ');

function bufferedFixture() {
  const calls = [];
  const packets = [];
  const device = { usesStackChanFrames: false, conn: { readyState: 'open', sendJson() {}, sendBinary(p) { packets.push(p[0]); } } };
  const speechProvider = { configured: true, synthesize: () => new Promise((resolve) => { calls.push(resolve); }) };
  const settle = (idx) => calls[idx]?.({ audio: Buffer.from([idx + 1]) });
  return { device, speechProvider, calls, packets, settle };
}

test('buffered speech plays in order, counts hits and calls TTS only once per chunk', async () => {
  const { device, speechProvider, calls, packets, settle } = bufferedFixture();
  const reading = speakToDevice(device, text, { downlinkPacing: false, ttsStartSubtitleDelayMs: 0, speechProvider });
  assert.equal(calls.length, 2);
  settle(1);
  settle(0);
  await new Promise(setImmediate);
  assert.equal(calls.length, 4);
  settle(3);
  settle(2);
  const metrics = await reading;
  assert.deepEqual(packets, [1, 2, 3, 4]);
  assert.equal(metrics.sentenceFirstWaitMs.length, 4);
  assert.equal(metrics.ttsPrefetchCount, 3);
  assert.equal(metrics.ttsPrefetchHits, 2);
});

test('buffered speech does not replenish the prefetch window after abort or a new audio epoch', async () => {
  for (const cancel of [(device, ctrl) => ctrl.abort(), (device) => { device.audioEpoch += 1; }]) {
    const ctrl = new AbortController();
    const { device, speechProvider, calls, packets, settle } = bufferedFixture();
    const reading = speakToDevice(device, text, { downlinkPacing: false, ttsStartSubtitleDelayMs: 0, signal: ctrl.signal, speechProvider });
    const started = calls.length;
    cancel(device, ctrl);
    settle(0);
    settle(1);
    await reading;
    assert.equal(started, 2);
    assert.equal(calls.length, 2);
    assert.deepEqual(packets, []);
  }
});

test('subtitle-only turns preserve legacy TTFA without reporting audio or diagnosing a pause', async () => {
  for (const streamed of [false, true]) {
    const { device, packets } = bufferedFixture();
    const startedAt = Date.now();
    const content = '这里是一条只显示字幕的回答。';
    const speak = (dev, reply, opts) => speakToDevice(dev, reply, { ...opts, downlinkPacing: false, ttsStartSubtitleDelayMs: 0 });
    const { reply, completed, metrics } = await runStreamingTurnReply({
      sessionId: 's_subtitles', turnId: 't_subtitles', device, speakToDevice: speak,
      hubClient: {
        async subscribeTurnDeltas(_sid, _tid, { onDelta }) {
          if (streamed) onDelta({ delta: content, textEnd: content.length });
          return { close() {} };
        },
        async waitForTurnReply() { return { status: 'completed', content }; },
      },
      stage: { updateSubtitle() {} }, sessionRouter: { getActiveSession: () => null },
      downlinkPacing: false, agentDispatchAt: startedAt,
    });
    assert.equal(metrics.streamed, streamed);
    assert.equal(metrics.sentPackets, 0);
    assert.deepEqual(packets, []);
    assert.equal(metrics.firstAudioAt, null);
    assert.equal(metrics.preTtsWaitMs, null);
    assert.equal(metrics.fallbackSynthWaitMs, null);
    const { lastTurn } = recordGatewayE2eTurn(null, { turnStartedAt: startedAt, completed, reply, turnMetrics: metrics });
    assert.ok(typeof lastTurn.ttfaMs === 'number' && lastTurn.ttfaMs >= 0, 'legacy subtitle-only TTFA');
    assert.equal(lastTurn.pauseDiagnosis, undefined);
  }
});

test('streaming queues a burst with bounded preparation and stops refilling after cancellation', async () => {
  const { device, speechProvider, calls, settle, packets } = bufferedFixture();
  const speaker = createStreamingSpeaker({ device, speechProvider, downlinkPacing: false, maxSentences: 8, maxChars: 500 });
  speaker.pushDelta({ delta: `${text} next` });
  assert.equal(calls.length, 2);
  settle(0);
  await new Promise(setImmediate);
  assert.equal(calls.length, 3);
  const aborted = speaker.abort();
  settle(1);
  settle(2);
  await aborted;
  assert.equal(calls.length, 3);
  assert.deepEqual(packets, [1]);
});

test('pause classification separates masked packet waits, generation and playback stalls', () => {
  const cases = [
    [{ streamed: true, ttsUnderruns: 0, ttsMaxInterSentenceGapMs: 149 }, 'smooth'],
    [{ streamed: false, toolCalls: 1, ttsUnderruns: 0 }, 'gen_wait_tool'],
    [{ streamed: true, ttsUnderruns: 0, interSentenceLlmWaitMaxMs: 180, ttsMaxInterSentenceGapMs: 180 }, 'gen_wait_llm'],
    [{ streamed: true, ttsUnderruns: 0, interSentenceSynthWaitMaxMs: 150 }, 'playback_synth_gap'],
    [{ streamed: true, ttsUnderruns: 1 }, 'playback_underrun'],
    [{ streamed: false, streamSuppressedByTool: true, ttsUnderruns: 1 }, 'mixed'],
  ];
  for (const [fields, diagnosis] of cases) {
    assert.equal(normalizeE2eTurnRecord({ ok: true, sentPackets: 3, streamSuppressed: false, ...fields }).pauseDiagnosis, diagnosis);
  }
  assert.equal(normalizeE2eTurnRecord({ streamed: true }).pauseDiagnosis, undefined);
});
