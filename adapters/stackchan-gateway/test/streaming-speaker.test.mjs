import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVoiceTurnPrompt,
  splitCompletedStreamingSentences,
  createStreamingSpeaker,
} from '../src/streamingSpeaker.mjs';
import { createHubClient } from '../src/hubClient.mjs';

test('buildVoiceTurnPrompt prepends concise spoken-style hint and supports opt-out', () => {
  const hinted = buildVoiceTurnPrompt('今天天气怎么样');
  assert.match(hinted, /\[StackChan 语音对话\]/);
  assert.match(hinted, /今天天气怎么样$/);
  assert.equal(buildVoiceTurnPrompt('今天天气怎么样', { enabled: false }), '今天天气怎么样');
  assert.equal(buildVoiceTurnPrompt('   '), '');
});

test('splitCompletedStreamingSentences splits only on confirmed boundaries and holds unclosed code blocks', () => {
  assert.deepEqual(splitCompletedStreamingSentences('正在查'), { readyRaw: '', remainder: '正在查' });
  assert.deepEqual(splitCompletedStreamingSentences('今天晴天。明天有'), {
    readyRaw: '今天晴天。',
    remainder: '明天有',
  });
  assert.deepEqual(splitCompletedStreamingSentences('Hello world. Next'), {
    readyRaw: 'Hello world.',
    remainder: ' Next',
  });
  assert.deepEqual(splitCompletedStreamingSentences('先看代码：\n```js\nconst a = 1;'), {
    readyRaw: '',
    remainder: '先看代码：\n```js\nconst a = 1;',
  });
  assert.deepEqual(splitCompletedStreamingSentences('先看代码：\n```js\nconst a = 1;\n```\n搞定了。'), {
    readyRaw: '先看代码：\n```js\nconst a = 1;\n```\n搞定了。',
    remainder: '',
  });
});

test('createStreamingSpeaker jump-starts TTS on first sentence before finish() and appends missing final tail', async () => {
  const sentJson = [];
  const synthCalls = [];
  const feedbackStates = [];
  const device = {
    id: 'dev-1',
    usesStackChanFrames: true,
    conn: {
      readyState: 'open',
      sendJson: (msg) => sentJson.push(msg),
      sendBinary: () => {},
    },
  };
  const speechProvider = {
    configured: true,
    async synthesize(sentence) {
      synthCalls.push(sentence);
      return { audio: Buffer.from('mock-audio') };
    },
  };
  const audioCodec = {
    async encodeToOpusPackets() {
      return [Buffer.from([0xf8, 0x01, 0x02])];
    },
  };
  const hardwareCtrl = {
    setFeedbackState: (_dev, state) => feedbackStates.push(state),
  };

  const speaker = createStreamingSpeaker({
    device,
    emotion: 'happy',
    speechProvider,
    audioCodec,
    downlinkPacing: false,
    hardwareCtrl,
  });

  speaker.pushDelta({ delta: '第一句已经好了。第二句正', textEpoch: 0, textEnd: 12 });
  // Wait briefly for the streaming worker to synthesize and emit sentence 1 before finish()
  await new Promise((r) => setTimeout(r, 25));

  assert.deepEqual(synthCalls, ['第一句已经好了。']);
  assert.ok(sentJson.some((m) => m.type === 'tts' && m.state === 'start'));
  assert.ok(sentJson.some((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === '第一句已经好了。'));
  assert.ok(!sentJson.some((m) => m.type === 'tts' && m.state === 'stop'));
  assert.deepEqual(feedbackStates, ['speaking']);

  let fallbackCalled = false;
  // Simulate finalContent containing the tail whose last WS delta was dropped
  const res = await speaker.finish('第一句已经好了。第二句正在收尾。', {
    fallbackSpeak: async () => { fallbackCalled = true; },
  });
  assert.equal(fallbackCalled, false);
  assert.equal(res.streamed, true);
  assert.equal(res.spokenSentences, 2);
  assert.deepEqual(synthCalls, ['第一句已经好了。', '第二句正在收尾。']);
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'start').length, 1);
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'stop').length, 1);
  assert.deepEqual(feedbackStates, ['speaking', 'idle']);
});

test('runStreamingTurnReply cleanly aborts in-flight streaming worker on waitForTurnReply error', async () => {
  const sentJson = [];
  const device = {
    id: 'dev-err',
    conn: { readyState: 'open', sendJson: (m) => sentJson.push(m), sendBinary: () => {} },
  };
  let deltaCb = null;
  let subClosed = false;
  const hubClient = {
    async subscribeTurnDeltas(_sid, _tid, { onDelta }) {
      deltaCb = onDelta;
      return { close() { subClosed = true; } };
    },
    async waitForTurnReply() {
      deltaCb({ delta: '已开始播报第一句。', textEpoch: 0, textEnd: 9 });
      await new Promise((r) => setTimeout(r, 20));
      throw new Error('HTTP 502');
    },
  };
  const { runStreamingTurnReply } = await import('../src/streamingSpeaker.mjs');
  await assert.rejects(
    () => runStreamingTurnReply({
      hubClient,
      sessionId: 's_1',
      turnId: 't_1',
      device,
      stage: { updateSubtitle() {} },
      sessionRouter: { getActiveSession: () => null },
      speakToDevice: async () => {},
      speechProvider: { configured: true, async synthesize() { return { audio: Buffer.from('a') }; } },
      audioCodec: { async encodeToOpusPackets() { return [Buffer.from([0xf8, 0x01])]; } },
      downlinkPacing: false,
    }),
    /HTTP 502/,
  );
  assert.equal(subClosed, true);
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'start').length, 1);
  assert.equal(sentJson.filter((m) => m.type === 'tts' && m.state === 'stop').length, 1);
});

test('createStreamingSpeaker falls back cleanly to finalContent when opening prefix was missed', async () => {
  const synthCalls = [];
  const device = {
    id: 'dev-2',
    conn: { readyState: 'open', sendJson: () => {}, sendBinary: () => {} },
  };
  const speaker = createStreamingSpeaker({
    device,
    speechProvider: {
      configured: true,
      async synthesize(sentence) { synthCalls.push(sentence); return { audio: Buffer.from('a') }; },
    },
    downlinkPacing: false,
  });

  // textEnd (20) > delta.length (4) means we joined mid-stream and missed the prefix
  speaker.pushDelta({ delta: '半截句。', textEpoch: 0, textEnd: 20 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(synthCalls.length, 0);

  let fallbackText = '';
  const res = await speaker.finish('完整的一句话。', {
    fallbackSpeak: async (txt) => {
      fallbackText = txt;
      return { spokenSentences: 1, sentPackets: 2 };
    },
  });
  assert.equal(res.streamed, false);
  assert.equal(fallbackText, '完整的一句话。');
});

test('hubClient.subscribeTurnDeltas negotiates Web PubSub, joins session group, and filters turn.delta by turnId', async () => {
  const sentFrames = [];
  const listeners = new Map();
  let closed = false;

  class MockWebSocket {
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 1;
      queueMicrotask(() => {
        for (const fn of listeners.get('open') || []) fn();
      });
    }
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
    send(data) {
      sentFrames.push(JSON.parse(data));
    }
    close() {
      closed = true;
      this.readyState = 3;
    }
  }

  const client = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      assert.equal(url, 'https://hub.example.test/api/pubsub/negotiate');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          mode: 'webpubsub',
          protocol: 'json.webpubsub.azure.v1',
          url: 'wss://wps.example.test/client/hubs/hub',
        }),
      };
    },
  });

  const received = [];
  const sub = await client.subscribeTurnDeltas('s_123', 't_abc', {
    onDelta: (ev) => received.push(ev),
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(sentFrames, [{ type: 'joinGroup', group: 'session:s_123', ackId: 1 }]);

  const emitMessage = (obj) => {
    for (const fn of listeners.get('message') || []) {
      fn({ data: JSON.stringify(obj) });
    }
  };
  emitMessage({
    type: 'message',
    data: { type: 'turn.delta', sessionId: 's_123', turnId: 't_other', payload: { delta: 'ignore', textEpoch: 0, textEnd: 6 } },
  });
  emitMessage({
    type: 'message',
    data: { type: 'turn.delta', sessionId: 's_123', turnId: 't_abc', payload: { delta: '你好。', textEpoch: 0, textEnd: 3 } },
  });

  assert.deepEqual(received, [{ delta: '你好。', textEpoch: 0, textEnd: 3 }]);
  assert.equal(sub.isConnected(), true);
  sub.close();
  assert.equal(closed, true);
  assert.equal(sub.isConnected(), false);
});

test('waitForTurnReply wakes immediately on Web PubSub terminal event while keeping low-frequency safety poll', async () => {
  const listeners = new Map();
  class MockWebSocket {
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => {
        for (const fn of listeners.get('open') || []) fn();
      });
    }
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
    send() {}
    close() { this.readyState = 3; }
  }

  let messagePolls = 0;
  let ready = false;
  const client = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/pubsub/negotiate')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://wps.example.test/hub' }),
        };
      }
      messagePolls += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          messages: ready ? [{ role: 'assistant', turnId: 't_wake', status: 'completed', content: '秒回结果。' }] : [],
        }),
      };
    },
  });

  const hints = [];
  const sub = await client.subscribeTurnDeltas('s_wake', 't_wake', {
    onDelta: () => {},
    onTerminalHint: (h) => hints.push(h),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sub.isConnected(), true);

  const startedAt = Date.now();
  const waitPromise = client.waitForTurnReply('s_wake', 't_wake', {
    wakeSource: sub,
    connectedPollIntervalMs: 5000,
    pollIntervalMs: 250,
    timeoutMs: 6000,
  });

  // Wait 60ms — should only have done 1 initial poll (NOT 250ms polling)
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(messagePolls, 1);

  // Emit canonical Hub turn.done + session.message -> should wake immediately (<1000ms, far below 5000ms connectedPollIntervalMs)
  ready = true;
  for (const fn of listeners.get('message') || []) {
    fn({
      data: JSON.stringify({
        type: 'message',
        data: {
          type: 'turn.done',
          sessionId: 's_wake',
          turnId: 't_wake',
          payload: {},
        },
      }),
    });
    fn({
      data: JSON.stringify({
        type: 'message',
        data: {
          type: 'session.message',
          sessionId: 's_wake',
          turnId: 't_wake',
          payload: { message: { role: 'assistant', turnId: 't_wake', content: '秒回结果。' } },
        },
      }),
    });
  }

  const reply = await waitPromise;
  const elapsed = Date.now() - startedAt;
  assert.equal(reply.status, 'completed');
  assert.equal(reply.content, '秒回结果。');
  assert.equal(messagePolls, 2);
  assert.deepEqual(hints.map((h) => h.type), ['turn.done', 'session.message']);
  assert.ok(elapsed < 1000, `expected event-driven wake < 1000ms, got ${elapsed}ms`);
  sub.close();
});

test('waitForTurnReply re-polls immediately on in-flight hint and falls back to fast polling on WS disconnect', async () => {
  const listeners = new Map();
  class MockWebSocket {
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => {
        for (const fn of listeners.get('open') || []) fn();
      });
    }
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
    send() {}
    close() { this.readyState = 3; }
  }

  // Case A: turn.done arrives WHILE first /messages HTTP fetch is in-flight -> immediate re-poll without sleeping 5000ms
  let pollsA = 0;
  const clientA = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/pubsub/negotiate')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://wps.example.test/hub' }) };
      }
      pollsA += 1;
      if (pollsA === 1) {
        // Emit turn.done while poll #1 is in-flight
        for (const fn of listeners.get('message') || []) {
          fn({ data: JSON.stringify({ type: 'message', data: { type: 'turn.done', sessionId: 's_a', turnId: 't_a', payload: {} } }) });
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ messages: [] }) };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ messages: [{ role: 'assistant', turnId: 't_a', status: 'completed', content: 'in-flight ok' }] }),
      };
    },
  });
  const subA = await clientA.subscribeTurnDeltas('s_a', 't_a', { onDelta: () => {} });
  await new Promise((r) => setTimeout(r, 15));
  const t0 = Date.now();
  const resA = await clientA.waitForTurnReply('s_a', 't_a', { wakeSource: subA, connectedPollIntervalMs: 5000, pollIntervalMs: 50, timeoutMs: 3000 });
  assert.equal(resA.status, 'completed');
  assert.equal(pollsA, 2);
  assert.ok(Date.now() - t0 < 500, 'in-flight terminal hint must trigger immediate re-poll');
  subA.close();

  // Case B: WS disconnects mid-turn -> wakes sleep and falls back to fast pollIntervalMs
  listeners.clear();
  let pollsB = 0;
  const clientB = createHubClient({
    hubUrl: 'https://hub.example.test',
    hostToken: 'host-tok',
    WebSocketImpl: MockWebSocket,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/pubsub/negotiate')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://wps.example.test/hub' }) };
      }
      pollsB += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          messages: pollsB >= 3 ? [{ role: 'assistant', turnId: 't_b', status: 'completed', content: 'fallback ok' }] : [],
        }),
      };
    },
  });
  const subB = await clientB.subscribeTurnDeltas('s_b', 't_b', { onDelta: () => {} });
  await new Promise((r) => setTimeout(r, 15));
  const t1 = Date.now();
  const waitB = clientB.waitForTurnReply('s_b', 't_b', { wakeSource: subB, connectedPollIntervalMs: 5000, pollIntervalMs: 30, timeoutMs: 3000 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pollsB, 1);
  for (const fn of listeners.get('close') || []) fn();
  const resB = await waitB;
  assert.equal(resB.status, 'completed');
  assert.equal(subB.isConnected(), false);
  assert.ok(Date.now() - t1 < 1000, 'WS disconnect must wake and fall back to fast polling');
});
