import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BACKGROUND_HANDOFF_PHRASE,
  BACKGROUND_ANNOUNCE_PREFIX,
  isDeviceIdleForAnnouncement,
  buildBackgroundAnnouncement,
  createBackgroundTurnWatcher,
} from '../src/backgroundTurnWatcher.mjs';
import { runStreamingTurnReply } from '../src/streamingSpeaker.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { waitForVoiceTurnReply } from '../src/streamingTurnWait.mjs';

test('voice background deadline defaults, clamps and opts out independently of the lease', () => {
  for (const [raw, expected] of [[undefined, 45_000], ['bad', 45_000], ['1', 5000], ['16000', 16_000], ['0', 0], ['false', 0]]) {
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
  let queued = 0, spoken = 0, locked = false;
  const watcher = createBackgroundTurnWatcher({
    devices: new Map([[device.id, device]]), logger: {},
    hubClient: { listMessages: async () => [{ turnId, role: 'assistant', status: 'done', content: 'RESULT' }] },
    listenMode: { getState: () => ({ quietUntilWake: locked }) },
    speak: ({ shouldStart }) => {
      if (++queued === 1) locked = true;
      if (shouldStart()) spoken += 1;
    },
  });
  t.after(watcher.stop);
  watcher.track({ deviceId: device.id, sessionId: crypto.randomUUID(), turnId });
  await watcher.tick();
  assert.equal(spoken, 0);
  assert.equal(watcher.getStatus().pendingCount, 1);
  locked = false;
  await watcher.tick();
  assert.equal(spoken, 1);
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
  t.mock.timers.tick(10);
  for (let i = 0; i < 3; i++) events.onTool({ name: 'search', phase: 'start', ordinal: 1, revision: 1 });
  events.onTool({ name: 'search', phase: 'finish', ordinal: 1, revision: 2, activeCount: 0 });
  await new Promise(setImmediate);
  assert.equal(pollSignal.aborted, false);
  events.onTool({ name: 'search', phase: 'start', ordinal: 2, activeCount: 1 });
  await new Promise(setImmediate);
  assert.equal(pollSignal.aborted, true);
  assert.equal((await pending).reply.status, 'background_handoff');
  assert.equal(controller.signal.aborted, false);
  assert.equal(closed, true);
});

test('slow, disabled, cancelled and already streaming turns never hand off early', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  for (const scenario of ['no tools', 'two finished', 'disabled', 'cancelled', 'queued', 'audio']) {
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
    if (scenario === 'queued' || scenario === 'audio') events.onDelta({ delta: 'SYNTHETIC_RESPONSE。' });
    if (scenario === 'audio') await sent.promise;
    if (scenario === 'two finished') events.onTool({ phase: 'finish', totalCount: 2, activeCount: 0 });
    else if (scenario !== 'no tools') events.onTool({ phase: 'start', totalCount: 3, activeCount: 1 });
    if (scenario === 'cancelled') controller.abort();
    t.mock.timers.tick(11);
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
