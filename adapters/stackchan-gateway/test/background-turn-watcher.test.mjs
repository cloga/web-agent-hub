import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';

import {
  BACKGROUND_HANDOFF_PHRASE,
  BACKGROUND_ANNOUNCE_PREFIX,
  isDeviceIdleForAnnouncement,
  buildBackgroundAnnouncement,
  createBackgroundTurnWatcher,
} from '../src/backgroundTurnWatcher.mjs';
import { runStreamingTurnReply } from '../src/streamingSpeaker.mjs';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createHubClient, DEFAULT_VOICE_BG_HANDOFF_MS } from '../src/hubClient.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { waitForVoiceTurnReply } from '../src/streamingTurnWait.mjs';

test('voice background deadline defaults, clamps and opts out independently of the lease', () => {
  assert.equal(DEFAULT_VOICE_BG_HANDOFF_MS, 25_000);
  for (const [raw, expected] of [[undefined, 25_000], ['bad', 25_000], ['1', 5000], ['16000', 16_000], ['0', 0], ['false', 0]]) {
    assert.equal(loadConfigFromEnv({ STACKCHAN_VOICE_BG_HANDOFF_MS: raw }).voiceBgHandoffMs, expected);
  }
});

test('quiet modes suppress ready results and expiry never wakes the device', async (t) => {
  const device = { id: crypto.randomUUID(), conn: { readyState: 'open' } };
  let state, now = 0;
  const listenMode = { getState: () => state };
  const spoken = [];
  const turnId = crypto.randomUUID();
  const watcher = createBackgroundTurnWatcher({
    devices: new Map([[device.id, device]]), listenMode, nowImpl: () => now, maxWaitMs: 1000, logger: {},
    hubClient: { listMessages: async () => [{ turnId, role: 'assistant', status: 'done', content: 'RESULT' }] },
    speak: ({ text }) => spoken.push(text),
  });
  t.after(watcher.stop);
  watcher.track({ deviceId: device.id, sessionId: crypto.randomUUID(), turnId });
  for (state of [{ mode: 'passive' }, { mode: 'quiet_lock' }, { mode: 'ambient', quietUntilWake: true }]) {
    await watcher.tick();
    assert.equal(watcher.getStatus().items[0]?.state, 'ready');
  }
  now = 1000;
  state = { mode: 'ambient' };
  await watcher.tick();
  assert.equal(watcher.getStatus().pendingCount, 0);
  assert.deepEqual(spoken, []);
});

test('a quiet lock acquired while speech is queued prevents playback until unlocked', async (t) => {
  const device = { id: crypto.randomUUID(), conn: { readyState: 'open' } };
  const turnId = crypto.randomUUID();
  let queued = 0, spoken = 0, locked = false, subtitles = 0;
  const watcher = createBackgroundTurnWatcher({
    devices: new Map([[device.id, device]]), logger: {},
    hubClient: { listMessages: async () => [{ turnId, role: 'assistant', status: 'done', content: 'RESULT' }] },
    listenMode: { getState: () => ({ quietUntilWake: locked }) },
    stage: { updateSubtitle: () => { subtitles++; } },
    speak: ({ shouldStart }) => {
      if (++queued === 1) locked = true;
      if (!shouldStart()) return { ok: true, sentPackets: 0, spokenSentences: 0 };
      spoken += 1;
      return { ok: true, sentPackets: 1 };
    },
  });
  t.after(watcher.stop);
  watcher.track({ deviceId: device.id, sessionId: crypto.randomUUID(), turnId });
  await watcher.tick();
  assert.equal(spoken, 0);
  assert.equal(subtitles, 0);
  assert.equal(watcher.getStatus().pendingCount, 1);
  locked = false;
  await watcher.tick();
  assert.equal(spoken, 1);
  assert.equal(subtitles, 1);
});

test('only confirmed delivery retires a result; retries never publish a premature Stage update', async (t) => {
  const device = { id: crypto.randomUUID(), conn: { readyState: 'open' } };
  const tracked = { deviceId: device.id, sessionId: crypto.randomUUID(), turnId: crypto.randomUUID() };
  const failures = [
    { ok: true, preempted: true }, { ok: true, deduplicated: true }, { ok: false },
    { ok: true, deviceCount: 0 }, { ok: true, sentPackets: 0, spokenSentences: 1 },
    { skipped: true }, undefined, new Error('offline'),
  ];
  let attempt = 0, polls = 0, subtitles = 0, staleGate;
  const delivery = Promise.withResolvers();
  const watcher = createBackgroundTurnWatcher({
    devices: new Map([[device.id, device]]), logger: {},
    hubClient: { listMessages: async () => {
      polls++;
      return [{ turnId: tracked.turnId, role: 'assistant', status: 'done', content: 'RESULT' }];
    } },
    stage: { async updateSubtitle() { subtitles++; throw new Error('stage unavailable'); } },
    speak: ({ shouldStart }) => {
      if (attempt === failures.length) {
        attempt++;
        assert.equal(staleGate(), false);
        assert.equal(shouldStart(), true);
        return delivery.promise;
      }
      staleGate = shouldStart;
      const outcome = failures[attempt++];
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  t.after(watcher.stop);
  watcher.track(tracked);
  for (let i = 0; i < failures.length; i++) {
    await watcher.tick();
    assert.equal(watcher.getStatus().items[0]?.state, 'ready', `attempt ${i}`);
    assert.equal(subtitles, 0);
  }
  const inFlight = watcher.tick();
  await watcher.tick();
  assert.equal(subtitles, 0);
  delivery.resolve({ ok: true, sentPackets: 2 });
  await inFlight;
  assert.equal(subtitles, 1);
  assert.equal(watcher.getStatus().pendingCount, 0);
  assert.equal(watcher.track(tracked), false);
  assert.equal(attempt, failures.length + 1);
  assert.equal(polls, 1);
});

test('a queued result cannot play on a replaced connection or outlive its deadline', async (t) => {
  const device = { id: crypto.randomUUID(), conn: { readyState: 'open' } };
  const devices = new Map([[device.id, device]]);
  const turnId = crypto.randomUUID();
  let now = 0, attempt = 0;
  const starts = [];
  const watcher = createBackgroundTurnWatcher({
    devices, nowImpl: () => now, maxWaitMs: 1000, logger: {},
    hubClient: { listMessages: async () => [{ turnId, role: 'assistant', status: 'done', content: 'RESULT' }] },
    speak: ({ shouldStart }) => {
      if (++attempt === 1) devices.set(device.id, { ...device, conn: { readyState: 'open' } });
      else now = 1000;
      starts.push(shouldStart());
      return { ok: true, sentPackets: 0 };
    },
  });
  t.after(watcher.stop);
  watcher.track({ deviceId: device.id, sessionId: crypto.randomUUID(), turnId });
  await watcher.tick();
  await watcher.tick();
  assert.deepEqual(starts, [false, false]);
  assert.equal(watcher.getStatus().pendingCount, 0);
});

test('real wire tool steps infer missing active counts without overriding explicit zero or replaying stale starts', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  for (const scenario of ['running', 'zero', 'finished', 'parallel', 'malformed', 'legacy']) {
    let ws;
    class Socket extends EventEmitter {
      constructor() { super(); ws = this; this.readyState = 1; }
      close() { this.readyState = 3; }
      send() {}
    }
    const hubClient = createHubClient({
      hubUrl: 'https://hub.example.test', WebSocketImpl: Socket,
      fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ mode: 'webpubsub', url: 'wss://example.test' }) }),
    });
    const final = Promise.withResolvers();
    hubClient.waitForTurnReply = () => final.promise;
    const sessionId = crypto.randomUUID(), turnId = crypto.randomUUID();
    const pending = waitForVoiceTurnReply({
      hubClient, sessionId, turnId, voiceBgHandoffMs: 10, speaker: { notifyTool() {} },
    });
    await new Promise(setImmediate);
    const totalCount = scenario === 'parallel' ? 2 : 1;
    const emit = (step, extra = {}) => ws.emit('message', JSON.stringify({
      type: 'message', data: { type: 'turn.tool', sessionId, turnId, payload: { totalCount, step, ...extra } },
    }));
    const step = { status: 'running', label: 'search', ordinal: totalCount, revision: 2 };
    if (scenario === 'legacy') emit({ phase: 'start', name: 'search' });
    else emit(step, scenario === 'zero' ? { activeCount: 0 } : scenario === 'malformed' ? { activeCount: null } : {});
    if (scenario === 'finished') {
      emit({ ...step, status: 'success', revision: 3 });
      emit(step);
    }
    if (scenario === 'parallel') emit({ ...step, status: 'success', ordinal: 1, revision: 3 });
    t.mock.timers.tick(10);
    final.resolve({ status: 'completed' });
    const { reply } = await pending;
    assert.equal(reply.status, ['zero', 'finished'].includes(scenario) ? 'completed' : 'background_handoff', scenario);
  }
});

test('poll abort is synchronous and a rejected losing poll cannot overturn handoff', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  for (const timing of ['immediate', 'late', 'before-poll']) {
    let events, aborted = false, polls = 0;
    const controller = new AbortController();
    const tool = { phase: 'start', totalCount: 3 };
    const pending = waitForVoiceTurnReply({
      signal: controller.signal, voiceBgHandoffMs: 10, speaker: { notifyTool() {} },
      hubClient: {
        subscribeTurnDeltas(_s, _t, handlers) {
          events = handlers;
          if (timing === 'before-poll') { t.mock.timers.tick(10); events.onTool(tool); }
          return { async close() { if (timing === 'late') throw new Error('close failed'); } };
        },
        waitForTurnReply(_s, _t, { signal }) {
          polls++;
          return new Promise((_, reject) => signal.addEventListener('abort', () => {
            aborted = true;
            if (timing === 'immediate') reject(signal.reason);
            else setImmediate(() => reject(signal.reason));
          }, { once: true }));
        },
      },
    });
    await new Promise(setImmediate);
    if (timing === 'before-poll') assert.equal(polls, 0);
    else {
      t.mock.timers.tick(10);
      events.onTool(tool);
      assert.equal(aborted, true);
    }
    assert.equal((await pending).reply.status, 'background_handoff');
    assert.equal(controller.signal.aborted, false);
    await new Promise(setImmediate);
  }
  await assert.rejects(waitForVoiceTurnReply({
    voiceBgHandoffMs: 10, hubClient: { waitForTurnReply: async () => { throw new Error('poll failed'); } },
  }), /poll failed/);
});

test('deadline rechecks late tool activity, ignores replays, and cancels only foreground polling', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const controller = new AbortController();
  let events, pollSignal, closed = false;
  const pending = waitForVoiceTurnReply({
    voiceBgHandoffMs: 10, signal: controller.signal,
    speaker: { pushDelta() {}, notifyTool() {}, hasSentReplyAudio: () => false },
    hubClient: {
      subscribeTurnDeltas(_s, _t, handlers) { events = handlers; return { close() { closed = true; } }; },
      waitForTurnReply(_s, _t, { signal }) {
        pollSignal = signal;
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true }));
      },
    },
  });
  await new Promise(setImmediate);
  for (let i = 0; i < 3; i++) events.onTool({ name: 'search', phase: 'start', ordinal: 1, revision: 1 });
  events.onTool({ name: 'search', phase: 'finish', ordinal: 1, revision: 2, activeCount: 0 });
  t.mock.timers.tick(10);
  events.onTool({ name: 'search', phase: 'start', ordinal: 1, revision: 1 });
  await new Promise(setImmediate);
  assert.equal(pollSignal.aborted, false);
  events.onTool({ name: 'search', phase: 'start', ordinal: 2, activeCount: 1 });
  await new Promise(setImmediate);
  assert.equal(pollSignal.aborted, true);
  assert.equal((await pending).reply.status, 'background_handoff');
  assert.equal(controller.signal.aborted, false);
  assert.equal(closed, true);
});

test('discarded pre-tool drafts do not block handoff even while synthesis is unresolved', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const draft = Promise.withResolvers(), final = Promise.withResolvers(), spoken = [];
  let events;
  const pending = runStreamingTurnReply({
    voiceBgHandoffMs: 10, onBackgroundTimeout: () => true,
    device: { conn: { readyState: 'open', sendJson() {} } }, downlinkPacing: false,
    speechProvider: { configured: true, synthesize: () => draft.promise },
    hubClient: {
      subscribeTurnDeltas(_s, _t, handlers) { events = handlers; return { close() {} }; },
      waitForTurnReply: () => final.promise,
    },
    speakToDevice: async (_, text) => spoken.push(text),
  });
  await new Promise(setImmediate);
  events.onDelta({ delta: 'SYNTHETIC_DRAFT。' });
  events.onTool({ phase: 'start', totalCount: 3, activeCount: 1 });
  t.mock.timers.tick(10);
  await new Promise(setImmediate);
  const early = [...spoken];
  draft.resolve({ audio: Buffer.from([1]) });
  final.resolve({ status: 'completed', content: '[SILENT]' });
  assert.deepEqual(early, [BACKGROUND_HANDOFF_PHRASE]);
  assert.equal((await pending).backgrounded, true);
});

test('light turns stay until the silent deadline; disabled, cancelled and started turns never hand off', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  for (const scenario of ['no tools', 'one finished', 'disabled', 'cancelled', 'terminal', 'started', 'audio']) {
    const controller = new AbortController();
    const final = Promise.withResolvers();
    const sent = Promise.withResolvers();
    let events;
    const tracked = [];
    const pending = runStreamingTurnReply({
      voiceBgHandoffMs: scenario === 'disabled' ? 0 : 10, signal: controller.signal,
      onBackgroundTimeout: (info) => tracked.push(info),
      device: { conn: { readyState: 'open', sendJson() {}, sendBinary: sent.resolve } }, downlinkPacing: false,
      speechProvider: { configured: true, synthesize: async () => ({ audio: Buffer.from([1]) }) },
      hubClient: {
        subscribeTurnDeltas(_s, _t, handlers) { events = handlers; return { close() {} }; },
        waitForTurnReply: () => final.promise,
      },
      speakToDevice: async () => {},
    });
    await new Promise(setImmediate);
    if (scenario === 'started' || scenario === 'audio') events.onDelta({ delta: 'SYNTHETIC_RESPONSE。' });
    if (scenario === 'started') await new Promise(setImmediate);
    if (scenario === 'audio') await sent.promise;
    if (scenario === 'one finished') events.onTool({ phase: 'finish', totalCount: 1, activeCount: 0 });
    else if (scenario !== 'no tools') events.onTool({ phase: 'start', totalCount: 3, activeCount: 1 });
    if (scenario === 'cancelled') controller.abort();
    if (scenario === 'terminal') events.onTerminalHint({ type: 'turn.done' });
    t.mock.timers.tick(['no tools', 'one finished'].includes(scenario) ? 44_999 : 45_001);
    await new Promise(setImmediate);
    final.resolve({ status: 'completed', content: '[SILENT]' });
    const out = await pending;
    assert.equal(out.reply.status, 'completed', scenario);
    assert.deepEqual(tracked, [], scenario);
  }
});

test('isDeviceIdleForAnnouncement blocks active turn/speaking/speech-capture and allows quiet standby', () => {
  const baseDev = { id: 'sc-1', mode: 'auto', conn: { readyState: 'open' }, listening: true, vad: { hasSpeech: () => false } };
  assert.equal(isDeviceIdleForAnnouncement(baseDev), true);
  assert.equal(isDeviceIdleForAnnouncement({ ...baseDev, activeTurnAbort: {} }), false);
  assert.equal(isDeviceIdleForAnnouncement({ ...baseDev, _speakingNow: true }), false);
  assert.equal(isDeviceIdleForAnnouncement({ ...baseDev, replyPlayback: true }), false);
  assert.equal(isDeviceIdleForAnnouncement({ ...baseDev, activeStreamSpeaker: {} }), false);
  assert.equal(isDeviceIdleForAnnouncement({ ...baseDev, continuationWatch: {} }), false);
  assert.equal(isDeviceIdleForAnnouncement({ ...baseDev, vad: { hasSpeech: () => true } }), false);
  assert.equal(isDeviceIdleForAnnouncement({ ...baseDev, mode: 'manual', listening: true, vad: null }), false);
  assert.equal(isDeviceIdleForAnnouncement({ ...baseDev, conn: { readyState: 'closed' } }), false);
});

test('buildBackgroundAnnouncement respects [SILENT], strips markdown/code blocks, and caps length', () => {
  assert.equal(buildBackgroundAnnouncement('[SILENT] 背景对话'), '');
  const text = buildBackgroundAnnouncement('家里的**网关**和米家设备已经恢复。\n```js\nconsole.log(1);\n```\n详情看 https://example.com 。' + '补充说明。'.repeat(50));
  assert.ok(text.startsWith(BACKGROUND_ANNOUNCE_PREFIX));
  assert.equal(text.includes('console.log'), false);
  assert.equal(text.includes('**'), false);
  assert.ok(text.length <= 220);
});

test('callback speech drops only the internal card header before parsing directives and speech limits', () => {
  for (const header of [
    '**✅ Chief 交接已完成** · `turnId=private-id`\n- **事项**：节点排查',
    '**✅ 后台深度研究已完成** · `model / high`\r\n- **主题**：网络延迟',
    '**⚠️ Chief 交接执行失败** · `t_short`\n- **事项**：设备状态',
    '**⚠️ 后台深度研究未完成**\n- **主题**：重连',
  ]) {
    assert.equal(buildBackgroundAnnouncement(`${header}\n\n路由器**断电**了。`), '路由器断电了。');
    assert.equal(buildBackgroundAnnouncement(`${header}\n\n[SILENT] 勿播报`), '');
    assert.equal(buildBackgroundAnnouncement(header), '');
  }
  assert.match(buildBackgroundAnnouncement('**✅ 检查完成**\n- 电视在线。\n\n网关在线。'), /电视在线/);
});

test('createBackgroundTurnWatcher defers announcement while device is busy and speaks once idle', async () => {
  let completed = false;
  const spoken = [];
  const stageUpdates = [];
  const device = { id: 'sc-1', conn: { readyState: 'open' }, activeTurnAbort: {}, listening: false, vadHadSpeech: false };
  const devices = new Map([['sc-1', device]]);

  const hubClient = createHubClient({
    hubUrl: 'https://hub.example',
    hostToken: 'tok',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        messages: completed
          ? [{ role: 'assistant', turnId: 't_bg_1', status: 'completed', content: '宿主机日志核验完成，没有异常。' }]
          : [],
      }),
    }),
  });

  const watcher = createBackgroundTurnWatcher({
    hubClient,
    devices,
    speak: async (args) => { spoken.push(args); return { ok: true }; },
    stage: { updateSubtitle: (p) => stageUpdates.push(p) },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's_1' }) },
    pollIntervalMs: 5000,
  });

  try {
    assert.equal(watcher.track({ deviceId: 'sc-1', sessionId: 's_1', turnId: 't_bg_1', transcript: '查宿主机' }), true);
    assert.equal(watcher.getStatus().pendingCount, 1);

    // Still running -> remains waiting
    await watcher.tick();
    assert.equal(watcher.getStatus().items[0].state, 'waiting');
    assert.equal(spoken.length, 0);

    // Completes while device is busy (activeTurnAbort set) -> ready, does NOT interrupt
    completed = true;
    await watcher.tick();
    assert.equal(watcher.getStatus().items[0].state, 'ready');
    assert.equal(spoken.length, 0);

    // Device becomes idle -> announces result and clears queue
    device.activeTurnAbort = null;
    await watcher.tick();
    assert.equal(watcher.getStatus().pendingCount, 0);
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].deviceId, 'sc-1');
    assert.ok(spoken[0].text.startsWith(BACKGROUND_ANNOUNCE_PREFIX));
    assert.ok(spoken[0].text.includes('宿主机日志核验完成'));
    assert.equal(stageUpdates.length, 1);
  } finally {
    watcher.stop();
  }
});

test('only explicit runtime interruptions prompt a retry, including aborted Hub messages', async () => {
  const retry = '刚才后台刚好切了一下版本，这条没来得及答完，你再说一遍就行。';
  const generic = '抱歉，助手暂时没有返回结果。';
  for (const [status, content, expected] of [
    ['aborted', 'Runtime disposed', retry], ['failed', 'Worker RESTARTED', retry],
    ['error', 'Host reloading', retry], ['failed', 'Request aborted', generic],
    ['failed', 'Failed to preload', generic],
  ]) {
    const spoken = [];
    const hubClient = createHubClient({
      hubUrl: 'https://hub.example.test',
      fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({
        messages: [{ role: 'system', turnId: 't1', status, content }],
      }) }),
    });
    const out = await runStreamingTurnReply({
      hubClient: { waitForTurnReply: hubClient.waitForTurnReply }, sessionId: 's1', turnId: 't1',
      device: { id: 'device', conn: { readyState: 'open', sendJson() {} } },
      onBackgroundTimeout: () => assert.fail('failed turns must not be tracked'),
      speakToDevice: async (_, text) => spoken.push(text),
    });
    assert.equal(out.reply.status, 'failed');
    assert.deepEqual(spoken, [expected], content);
  }
});

test('runStreamingTurnReply speaks background handoff phrase and tracks turn on hard_cap timeout', async () => {
  const spoken = [];
  const tracked = [];
  const hubClient = createHubClient({
    hubUrl: 'https://hub.example',
    hostToken: 'tok',
    pollIntervalMs: 10,
    turnTimeoutMs: 30,
    turnMaxTimeoutMs: 30,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ messages: [] }),
    }),
  });
  hubClient.subscribeTurnDeltas = async () => ({ close() {}, isConnected: () => false, getWakeSeq: () => 0, onWake: () => () => {} });

  const out = await runStreamingTurnReply({
    hubClient,
    sessionId: 's_1',
    turnId: 't_timeout_bg',
    device: { id: 'sc-1', conn: { readyState: 'open', sendJson() {} } },
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's_1' }) },
    speakToDevice: async (_dev, text) => { spoken.push(text); return { spokenSentences: 1, sentPackets: 1 }; },
    speechProvider: { configured: false },
    onBackgroundTimeout: (info) => { tracked.push(info); return true; },
    agentDispatchAt: Date.now(),
  });

  assert.equal(out.completed, false);
  assert.equal(out.backgrounded, true);
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0].turnId, 't_timeout_bg');
  assert.deepEqual(spoken, [BACKGROUND_HANDOFF_PHRASE]);
});

test('lease timeout hands off only when no reply audio was sent and the user did not cancel', async () => {
  for (const [audioWasSent, cancelDuringCleanup] of [[false, false], [true, false], [false, true]]) {
    const controller = new AbortController();
    const touches = [];
    const spoken = [];
    const tracked = [];
    let sawPacket;
    const packetSent = new Promise((resolve) => { sawPacket = resolve; });
    let releaseSynth;
    const pendingSynth = new Promise((resolve) => { releaseSynth = resolve; });
    const content = '这句话已经开始准备，但不一定已经播放。';
    const activityLease = { touch: (kind) => touches.push(kind) };
    let closed = false;
    const subscription = { close() { closed = true; } };
    const device = { id: 'sc-lease', usesStackChanFrames: false, conn: { readyState: 'open', sendJson() {}, sendBinary: sawPacket } };
    const out = await runStreamingTurnReply({
      device, sessionId: 's_1', turnId: 't_lease', downlinkPacing: false, signal: controller.signal,
      hubClient: {
        createTurnLease: () => activityLease,
        async subscribeTurnDeltas(_sid, _tid, { onDelta, onActivity }) {
          onActivity();
          onDelta({ delta: content, textEnd: content.length });
          return subscription;
        },
        async waitForTurnReply(_sid, _tid, opts) {
          assert.equal(opts.activityLease, activityLease);
          assert.equal(opts.wakeSource, subscription);
          if (audioWasSent) await packetSent;
          else setImmediate(() => {
            if (cancelDuringCleanup) controller.abort();
            releaseSynth({ audio: Buffer.from([1]) });
          });
          return { status: 'timeout', timeoutReason: 'hard_cap', leaseExtensions: touches.length };
        },
      },
      stage: { updateSubtitle() {} },
      sessionRouter: { getActiveSession: () => null },
      speechProvider: { configured: true, synthesize: () => audioWasSent ? { audio: Buffer.from([1]) } : pendingSynth },
      speakToDevice: async (_dev, text) => { spoken.push(text); },
      onBackgroundTimeout: (info) => { tracked.push(info); return true; },
    });
    assert.deepEqual(touches, ['state', 'delta']);
    assert.equal(closed, true);
    assert.equal(out.completed, false);
    assert.equal(out.metrics.preTtsWaitMs, undefined, 'timeout notice is not Agent playback');
    const handedOff = !audioWasSent && !cancelDuringCleanup;
    assert.equal(Boolean(out.backgrounded), handedOff);
    assert.deepEqual(tracked.map(({ turnId }) => turnId), handedOff ? ['t_lease'] : []);
    assert.deepEqual(spoken, handedOff ? [BACKGROUND_HANDOFF_PHRASE] : []);
  }
});

test('backgroundTurnWatcher refreshes listenMode and resumes continuous auto-listening after announcement (#1625)', async (t) => {
  const resumed = [];
  const replied = [];
  const device = { id: 'sc-bg-resume', mode: 'auto', conn: { readyState: 'open' }, listening: false };
  const turnId = crypto.randomUUID();
  const watcher = createBackgroundTurnWatcher({
    devices: new Map([[device.id, device]]),
    listenMode: { getState: () => ({ mode: 'ambient' }), markReplied: (id) => replied.push(id) },
    resumeAutoListening: (dev) => resumed.push(dev.id),
    hubClient: { listMessages: async () => [{ turnId, role: 'assistant', status: 'completed', content: '查到了，设备都正常。' }] },
    speak: async () => ({ ok: true, sentPackets: 2 }),
    logger: {},
  });
  t.after(watcher.stop);
  watcher.track({ deviceId: device.id, sessionId: 's_bg_1', turnId });
  await watcher.tick();
  assert.deepEqual(replied, ['sc-bg-resume']);
  assert.deepEqual(resumed, ['sc-bg-resume']);

  // Manual mode never triggers resumeAutoListening
  device.mode = 'manual';
  const turnId2 = crypto.randomUUID();
  watcher.track({ deviceId: device.id, sessionId: 's_bg_1', turnId: turnId2 });
  const watcher2 = createBackgroundTurnWatcher({
    devices: new Map([[device.id, device]]),
    listenMode: { getState: () => ({ mode: 'ambient' }), markReplied: (id) => replied.push(id) },
    resumeAutoListening: (dev) => resumed.push(dev.id),
    hubClient: { listMessages: async () => [{ turnId: turnId2, role: 'assistant', status: 'completed', content: '手动模式结果。' }] },
    speak: async () => ({ ok: true, sentPackets: 2 }),
    logger: {},
  });
  t.after(watcher2.stop);
  watcher2.track({ deviceId: device.id, sessionId: 's_bg_1', turnId: turnId2 });
  await watcher2.tick();
  assert.deepEqual(resumed, ['sc-bg-resume']);

  // Entering passive/quiet_lock during speak() must NOT call markReplied or resumeAutoListening
  const quietDevice = { id: 'sc-bg-quiet', mode: 'auto', conn: { readyState: 'open' }, listening: false };
  const quietReplied = [];
  const quietResumed = [];
  let quietState = { mode: 'active', quietUntilWake: false };
  const turnId3 = crypto.randomUUID();
  const watcher3 = createBackgroundTurnWatcher({
    devices: new Map([[quietDevice.id, quietDevice]]),
    listenMode: {
      getState: () => quietState,
      markReplied: (id) => {
        quietReplied.push(id);
        quietState = { mode: 'active', quietUntilWake: false };
      },
    },
    resumeAutoListening: (dev) => quietResumed.push(dev.id),
    hubClient: { listMessages: async () => [{ turnId: turnId3, role: 'assistant', status: 'completed', content: '安静模式测试结果。' }] },
    speak: async () => {
      quietState = { mode: 'passive', passiveReason: 'quiet_lock', quietUntilWake: true };
      return { ok: true, sentPackets: 2 };
    },
    logger: {},
  });
  t.after(watcher3.stop);
  watcher3.track({ deviceId: quietDevice.id, sessionId: 's_bg_1', turnId: turnId3 });
  await watcher3.tick();
  assert.deepEqual(quietReplied, []);
  assert.deepEqual(quietResumed, []);
  assert.equal(quietState.mode, 'passive');
});

test('gatewayAsrTurn refreshes listenMode and resumes auto-listening after slow turn moves to background (#1625)', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 200_000 });
  const resumed = [];
  const replied = [];
  const spoken = [];
  const tracked = [];
  const device = {
    id: 'sc-bg-turn',
    mode: 'auto',
    voiceBargeIn: false,
    conn: { sendJson() {}, readyState: 'open' },
    audioChunks: [],
    activeTurnAbort: null,
    activeTurnId: '',
    activeTurnSessionId: '',
    listening: false,
  };
  let deltaHandlers;
  const hubClient = {
    async sendTurn(sid) { return { turnId: 't_slow_bg', sessionId: sid }; },
    async subscribeTurnDeltas(_sid, _tid, handlers) { deltaHandlers = handlers; return { close() {} }; },
    waitForTurnReply(_sid, _tid, { signal }) {
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true }));
    },
  };
  const handler = createGatewayAsrTurnHandler({
    voiceBgHandoffMs: 10,
    backgroundTurnWatcher: { track: (info) => { tracked.push(info); return true; } },
    captureCameraOnListen: false, maxKeyframesPerTurn: 0, voicePromptHint: true, deepModel: '',
    downlinkPacing: false, downlinkPrebufferFrames: 0,
    supportsStackChanFrames: () => true, stopDeviceVad: () => {}, abortDeviceAsr: () => {},
    createDeferredAsrSession: () => null, releaseDialogFocus: () => {},
    resumeAutoListening: (dev) => resumed.push(dev.id),
    startContinuationWatch: () => {}, stopContinuationWatch: () => {}, resetContinuationState: () => {},
    computePreSttMergePlan: () => ({ savedPrefix: '' }), resumeContinuationListening: () => {},
    schedulePostTurn: () => {},
    getDevicePipelineMode: () => 'chat', getSpeechProvider: () => 'volcengine', getAsrProvider: () => 'volcengine',
    getSpeechVoice: () => '', setSpeechProvider: () => {},
    getSpeedPreset: () => 'fast', setSpeedPreset: () => {},
    getVolume: () => 80, setVolume: () => {},
    speechProvider: { configured: false }, audioCodec: {}, audioFrontend: {}, asrTelemetry: null,
    e2eTelemetry: null, recordGatewayE2eTurn: null, thinkingCue: null, networkAlert: null,
    speakerProfiles: null, speakerGaze: null,
    listenMode: { getState: () => ({ mode: 'ambient' }), markReplied: (id) => replied.push(id) },
    ambientGate: null, turnTrace: null,
    hardwareCtrl: { setFeedbackState: () => {}, stopPulse: () => {}, getVolume: () => 80 },
    stage: { updateSubtitle: () => {} },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's_1' }), getComputeBinding: () => ({ hostId: 'h1', speedPreset: 'fast' }) },
    hubClient,
    werewolf: { isActive: () => false }, unbindWerewolf: () => {}, homework: null,
    clearWerewolfUi: () => {}, clearStaleWerewolfUi: () => {},
    audioFocus: { release: () => {} }, visionBuffer: { sampleFrames: () => [] },
    resolveTargetSession: async () => ({ ok: true, sessionId: 's_1' }),
    speakToDevice: async (_d, text) => { spoken.push(text); return { sentPackets: 1 }; },
    stopVoiceTurn: async () => {},
    lastDiagnostics: {}, telemetry: { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null },
    logger: { info() {}, warn() {}, error() {} },
  });

  const run = handler(device, { text: '帮我查一下最近的日志' });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  deltaHandlers.onTool({ name: 'grep', phase: 'start', totalCount: 3, activeCount: 1 });
  t.mock.timers.tick(15);
  await run;

  assert.equal(tracked.length, 1);
  assert.deepEqual(spoken, [BACKGROUND_HANDOFF_PHRASE]);
  assert.deepEqual(replied, ['sc-bg-turn']);
  assert.deepEqual(resumed, ['sc-bg-turn']);
});

test('watchBackgroundResearch polls cb_vbr_* callbacks, ignores stale/streaming, deduplicates, refreshes listenMode, and respects quiet modes', async (t) => {
  let now = 1_000_000;
  let state = { mode: 'passive' };
  const spoken = [];
  const replied = [];
  const resumed = [];
  const stageUpdates = [];
  const device = { id: 'sc-vbr-1', mode: 'auto', conn: { readyState: 'open' }, listening: false };
  const messages = [
    // Older than sinceMs - 2000 -> ignored
    { role: 'assistant', messageId: 'cb_vbr_old', turnId: 'vbr_old', status: 'completed', createdAt: now - 5000, content: '旧结果不应播报。' },
    // Still streaming -> ignored
    { role: 'assistant', messageId: 'cb_vbr_stream', turnId: 'vbr_stream', status: 'streaming', createdAt: now + 100, content: '流式中间态。' },
    // Unrelated normal assistant message -> ignored
    { role: 'assistant', messageId: 'm_normal_1', turnId: 't_normal_1', status: 'completed', createdAt: now + 200, content: '普通回复。' },
    // Matching completed background research callback -> picked up
    { role: 'assistant', messageId: 'cb_vbr_1', turnId: 'vbr_task_1', status: 'completed', createdAt: new Date(now + 500).toISOString(), content: '深度代码排查完成，根因在连接池超时。' },
  ];
  const watcher = createBackgroundTurnWatcher({
    devices: new Map([[device.id, device]]),
    listenMode: { getState: () => state, markReplied: (id) => replied.push(id) },
    resumeAutoListening: (dev) => resumed.push(dev.id),
    stage: { updateSubtitle: (p) => stageUpdates.push(p) },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's_vbr' }) },
    hubClient: { listMessages: async () => messages },
    speak: async (args) => { spoken.push(args); return { ok: true, sentPackets: 2 }; },
    nowImpl: () => now,
    maxWaitMs: 60_000,
    logger: {},
  });
  t.after(watcher.stop);

  assert.equal(watcher.watchBackgroundResearch({ deviceId: device.id, sessionId: 's_vbr', sinceMs: now }), true);
  // Updating same device+session keeps earliest sinceMs
  assert.equal(watcher.watchBackgroundResearch({ deviceId: device.id, sessionId: 's_vbr', sinceMs: now + 10_000 }), true);

  // Passive / quiet_lock suppresses announcement but queues item as ready
  await watcher.tick();
  assert.equal(spoken.length, 0);
  assert.equal(watcher.getStatus().pendingCount, 1);
  assert.equal(watcher.getStatus().items[0].turnId, 'vbr_task_1');
  assert.equal(watcher.getStatus().items[0].state, 'ready');

  state = { mode: 'quiet_lock' };
  await watcher.tick();
  assert.equal(spoken.length, 0);

  // Back to ambient + idle -> announces once, refreshes listenMode & auto-listening
  state = { mode: 'ambient' };
  await watcher.tick();
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, '深度代码排查完成，根因在连接池超时。');
  assert.deepEqual(replied, ['sc-vbr-1']);
  assert.deepEqual(resumed, ['sc-vbr-1']);
  assert.equal(stageUpdates.length, 1);
  assert.equal(watcher.getStatus().pendingCount, 0);

  // Subsequent tick deduplicates by announced set (does not re-announce)
  await watcher.tick();
  assert.equal(spoken.length, 1);

  // Expiry cleans up watch without speaking
  now += 70_000;
  messages.push({ role: 'assistant', messageId: 'cb_vbr_2', turnId: 'vbr_task_2', status: 'completed', createdAt: now, content: '过期后的新结果。' });
  await watcher.tick();
  assert.equal(spoken.length, 1);
});

test('only fresh, explicitly non-private readonly Chief cards announce once alongside research when idle', async (t) => {
  const device = { id: 'sc-chief', conn: { readyState: 'open' }, _speakingNow: true };
  const spoken = [];
  const now = Date.now();
  const meta = { chiefCallback: true, scope: 'readonly', highPrivacy: false, handoffTurnId: 't_chief_result' };
  const card = { role: 'assistant', messageId: 'm_chh_cb_ok', createdAt: now, meta,
    content: `**✅ Chief 交接已完成** · \`t_chief_result\`\n- **事项**：${'诊断'.repeat(90)}\n\n两个节点均在线。` };
  const messages = [
    { meta: undefined },
    { meta: { ...meta, scope: 'action' } },
    { meta: { ...meta, highPrivacy: true, backgroundResearch: true } },
    { meta: { ...meta, highPrivacy: undefined } },
    { meta: { ...meta, chiefCallback: false } },
    { meta: { ...meta, scope: undefined } },
    { meta: { ...meta, handoffTurnId: undefined } },
    { messageId: 'm_regular', turnId: 'vbr_unrelated', meta: undefined },
    { messageId: 'm_regular_meta', meta: { backgroundResearch: true } },
    { messageId: 'm_regular_chief' },
    { createdAt: now - 5000 },
    { status: 'pending' },
    { status: 'streaming' },
    { role: 'user' },
  ].map((overrides, i) => ({ ...card, messageId: `m_chh_cb_skip_${i}`, content: 'Do not speak.', ...overrides }));
  const watcher = createBackgroundTurnWatcher({
    devices: new Map([[device.id, device]]), hubClient: { listMessages: async () => messages },
    speak: async ({ text }) => { spoken.push(text); return { sentPackets: 1 }; },
    nowImpl: () => now, logger: {},
  });
  t.after(watcher.stop);
  watcher.watchBackgroundResearch({ deviceId: device.id, sessionId: 's_voice', sinceMs: now });
  await watcher.tick();
  assert.equal(watcher.getStatus().pendingCount, 0);
  messages.push(card, { role: 'assistant', messageId: 'cb_vbr_done', createdAt: now, content: '本机查询完成。' });
  await watcher.tick();
  assert.equal(watcher.getStatus().pendingCount, 2);
  assert.deepEqual(spoken, []);
  device._speakingNow = false;
  await watcher.tick();
  await watcher.tick();
  assert.deepEqual(spoken, ['两个节点均在线。', '本机查询完成。']);
});

test('inline Chief readback retires a callback queued during the foreground turn', async (t) => {
  const device = { id: 'sc-inline', conn: { readyState: 'open' }, activeTurnAbort: {} };
  const receipt = { handoffTurnId: 't_inline', scope: 'readonly' };
  const card = { role: 'assistant', messageId: 'm_chh_cb_inline', content: 'Already answered.',
    meta: { ...receipt, chiefCallback: true, highPrivacy: false } };
  const hubClient = createHubClient({
    hubUrl: 'https://hub.example.test',
    fetchImpl: async () => Response.json({ session: { chiefHandoffs: [receipt] }, messages: [card] }),
  });
  const spoken = [];
  const watcher = createBackgroundTurnWatcher({
    devices: new Map([[device.id, device]]), hubClient,
    speak: async ({ text }) => { spoken.push(text); return { sentPackets: 1 }; },
  });
  t.after(watcher.stop);
  watcher.watchBackgroundResearch({ deviceId: device.id, sessionId: 's_inline' });
  await watcher.tick();
  assert.equal(watcher.getStatus().pendingCount, 1);
  receipt.consumedAt = new Date().toISOString();
  device.activeTurnAbort = null;
  await watcher.tick();
  assert.equal(watcher.getStatus().pendingCount, 0);
  assert.deepEqual(spoken, []);
});

test('gatewayAsrTurn arms one callback watch from live or final tool evidence, including pending approval', async () => {
  const watched = [];
  const spoken = [];
  let liveTool, reportedTool;
  const device = {
    id: 'sc-vbr-turn',
    mode: 'auto',
    voiceBargeIn: false,
    conn: { sendJson() {}, readyState: 'open' },
    audioChunks: [],
    activeTurnAbort: null,
    activeTurnId: '',
    activeTurnSessionId: '',
    listening: false,
  };
  const hubClient = {
    async sendTurn(sid) { return { turnId: 't_vbr_dispatch', sessionId: sid }; },
    async subscribeTurnDeltas(_sid, _tid, handlers) {
      if (liveTool) {
        handlers.onTool({ name: liveTool, phase: 'start', ordinal: 1, revision: 1, activeCount: 1 });
        handlers.onTool({ name: liveTool, phase: 'finish', ordinal: 1, revision: 2, activeCount: 0 });
      }
      return { close() {} };
    },
    async waitForTurnReply() {
      return { status: 'completed', content: '请到网页待你拍板确认。',
        message: reportedTool ? { toolBreakdown: [{ name: reportedTool, calls: 1 }] } : {} };
    },
  };
  const handler = createGatewayAsrTurnHandler({
    backgroundTurnWatcher: {
      track: () => true,
      watchBackgroundResearch: (info) => { watched.push(info); return true; },
    },
    captureCameraOnListen: false, maxKeyframesPerTurn: 0, voicePromptHint: true, deepModel: '',
    downlinkPacing: false, downlinkPrebufferFrames: 0,
    supportsStackChanFrames: () => true, stopDeviceVad: () => {}, abortDeviceAsr: () => {},
    createDeferredAsrSession: () => null, releaseDialogFocus: () => {},
    resumeAutoListening: () => {},
    startContinuationWatch: () => {}, stopContinuationWatch: () => {}, resetContinuationState: () => {},
    computePreSttMergePlan: () => ({ savedPrefix: '' }), resumeContinuationListening: () => {},
    schedulePostTurn: () => {},
    getDevicePipelineMode: () => 'chat', getSpeechProvider: () => 'volcengine', getAsrProvider: () => 'volcengine',
    getSpeechVoice: () => '', setSpeechProvider: () => {},
    getSpeedPreset: () => 'fast', setSpeedPreset: () => {},
    getVolume: () => 80, setVolume: () => {},
    speechProvider: { configured: false }, audioCodec: {}, audioFrontend: {}, asrTelemetry: null,
    e2eTelemetry: null, recordGatewayE2eTurn: null, thinkingCue: null, networkAlert: null,
    speakerProfiles: null, speakerGaze: null,
    listenMode: { getState: () => ({ mode: 'ambient' }), markReplied: () => {} },
    ambientGate: null, turnTrace: null,
    hardwareCtrl: { setFeedbackState: () => {}, stopPulse: () => {}, getVolume: () => 80 },
    stage: { updateSubtitle: () => {} },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's_vbr_turn' }), getComputeBinding: () => ({ hostId: 'h1', speedPreset: 'fast' }) },
    hubClient,
    werewolf: { isActive: () => false }, unbindWerewolf: () => {}, homework: null,
    clearWerewolfUi: () => {}, clearStaleWerewolfUi: () => {},
    audioFocus: { release: () => {} }, visionBuffer: { sampleFrames: () => [] },
    resolveTargetSession: async () => ({ ok: true, sessionId: 's_vbr_turn' }),
    speakToDevice: async (_d, text) => { spoken.push(text); return { sentPackets: 1 }; },
    stopVoiceTurn: async () => {},
    lastDiagnostics: {}, telemetry: { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null },
    logger: { info() {}, warn() {}, error() {} },
  });

  for ([liveTool, reportedTool] of [
    ['start_background_research', null], [null, 'handoff_to_chief'], ['handoff_to_chief', 'grep'],
    ['start_background_research', 'view'], ['handoff_to_chief', 'handoff_to_chief'], ['view', 'grep'],
  ]) {
    await handler(device, { text: '帮我查一下节点状态' });
    assert.equal(spoken.splice(0).length, 1);
    if (liveTool === 'view') {
      assert.equal(watched.length, 0);
      continue;
    }
    assert.equal(watched.length, 1, `${liveTool} / ${reportedTool}`);
    const watch = watched.pop();
    assert.equal(watch.deviceId, 'sc-vbr-turn');
    assert.equal(watch.sessionId, 's_vbr_turn');
    assert.equal(typeof watch.sinceMs, 'number');
  }
});

test('backgroundTurnWatcher.hasPending tracks active background turns and research watches and prunes expired entries (#1640)', (t) => {
  let now = 1_000_000;
  const watcher = createBackgroundTurnWatcher({
    hubClient: { listMessages: async () => [] },
    maxWaitMs: 5_000,
    pollIntervalMs: 60_000,
    nowImpl: () => now,
    logger: {},
  });
  t.after(watcher.stop);
  assert.equal(watcher.hasPending(), false);
  assert.equal(watcher.track({ deviceId: 'sc-1', sessionId: 's_1', turnId: 't_1' }), true);
  assert.equal(watcher.hasPending(), true);
  now += 4_999;
  assert.equal(watcher.hasPending(), true);
  now += 1;
  assert.equal(watcher.hasPending(), false);
  assert.equal(watcher.getStatus().pendingCount, 0);

  assert.equal(watcher.watchBackgroundResearch({ deviceId: 'sc-1', sessionId: 's_1', sinceMs: now }), true);
  assert.equal(watcher.hasPending(), true);
  now += 4_999;
  assert.equal(watcher.hasPending(), true);
  now += 1;
  assert.equal(watcher.hasPending(), false);

  // Disconnected devices must not keep an empty/draining gateway busy, while preserving entries for reconnects
  const liveDevices = new Map([['sc-live', { id: 'sc-live', conn: { readyState: 'open' } }]]);
  const liveWatcher = createBackgroundTurnWatcher({
    devices: liveDevices,
    hubClient: { listMessages: async () => [] },
    maxWaitMs: 5_000,
    pollIntervalMs: 60_000,
    nowImpl: () => now,
    logger: {},
  });
  t.after(liveWatcher.stop);
  assert.equal(liveWatcher.track({ deviceId: 'sc-live', sessionId: 's_live', turnId: 't_live' }), true);
  assert.equal(liveWatcher.watchBackgroundResearch({ deviceId: 'sc-live', sessionId: 's_live', sinceMs: now }), true);
  assert.equal(liveWatcher.hasPending(), true);
  liveDevices.delete('sc-live');
  assert.equal(liveWatcher.hasPending(), false, 'disconnected device must not block empty-child retirement or drain');
  assert.equal(liveWatcher.getStatus().pendingCount, 1, 'entry remains retained for non-draining reconnects');
  liveDevices.set('sc-live', { id: 'sc-live', conn: { readyState: 'open' } });
  assert.equal(liveWatcher.hasPending(), true, 'reconnected device restores pending status');
});

