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
