import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';
import { buildGatewayBundle } from '../scripts/build-release.mjs';
import { packOpusPacketsToOgg } from '../src/audioCodec.mjs';
import { speakToDevice } from '../src/deviceSpeaker.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createPhysicalInteraction } from '../src/physicalInteraction.mjs';
import { parseXiaozhiJson } from '../src/protocol.mjs';
import { createStageHub } from '../src/stageHub.mjs';

const events = ['screen_poke', 'fall_tipped', 'fall_recovered', 'hard_shake'];
const fallSubtitle = { author: 'StackChan', text: '呜呜呜…', emotion: 'fall_cry', seatNumber: 0 };
const pokeText = '哼！轻一点嘛，别弹我！';
const shakeCryText = '呜呜，晃得我好难受，轻一点嘛！';
const spokenReactions = [
  ['screen_poke', 'poke_angry', pokeText],
  ['hard_shake', 'fall_cry', shakeCryText],
  ['hard_shake', 'fall_dizzy', '哎呀呀，晃得我头好晕，轻一点哦！'],
];

test('device events are allowlisted and carry no caller-supplied speech or identity', () => {
  for (const event of events) {
    const raw = { type: 'device_event', event, deviceId: 'other', text: 'untrusted' };
    assert.deepEqual(parseXiaozhiJson(JSON.stringify(raw)), { type: 'device_event', event });
    for (const emotion of ['fall_cry', 'fall_dizzy', 'stumped_dizzy', 'fall_dizzy ', ['fall_cry'], {}, 1, null]) {
      const allowed = ['fall_tipped', 'hard_shake'].includes(event) && ['fall_cry', 'fall_dizzy'].includes(emotion);
      assert.deepEqual(parseXiaozhiJson(JSON.stringify({ ...raw, emotion })),
        { type: 'device_event', event, ...(allowed ? { emotion } : {}) });
    }
  }
  for (const event of [undefined, 'shake', 'constructor', 'screen_poke ', ['fall_tipped'], 1, null]) {
    assert.equal(parseXiaozhiJson(JSON.stringify({ type: 'device_event', event, emotion: 'fall_dizzy' })), null);
  }
});

test('physical feedback plays without sending conversation, avatar or on-device subtitle updates', async () => {
  const frames = [];
  const replyPlayback = [];
  const packet = Buffer.from([0x78, 0xaa]);
  const device = { onReplyPlayback: (started) => replyPlayback.push(started),
    audioFormat: 'opus', audioFrameDurationMs: 20, usesStackChanFrames: false, conn: {
    readyState: 'open', sendJson: (msg) => frames.push(msg), sendBinary: (data) => frames.push(data),
  } };
  await speakToDevice(device, '哼！别弹我！', {
    audio: packOpusPacketsToOgg([packet], { frameDurationMs: 20 }), downlinkPacing: false,
    physicalFeedback: true, ttsStartSubtitleDelayMs: 0,
  });
  assert.deepEqual(frames, [
    { type: 'tts', state: 'start', physical_feedback: true },
    packet,
    { type: 'tts', state: 'stop', physical_feedback: true },
  ]);
  assert.deepEqual(replyPlayback, [], 'physical feedback must not suppress normal listen:start');
});

test('all four events have independent cooldowns per device, but only pokes and shakes use the speaker', async () => {
  const a = { id: 'a', conn: { readyState: 'open' } }, b = { id: 'b', conn: { readyState: 'open' } };
  const played = [], updates = [];
  let time = 0;
  const gate = createPhysicalInteraction({
    now: () => time, isBusy: () => false, stage: { updateSubtitle: (record) => updates.push(record) },
    async speakToDevice(device, text, { shouldStart, physicalFeedback }) {
      if (shouldStart()) played.push({ device, text, physicalFeedback });
    },
  });
  for (const [event, duration] of events.map((event, i) => [event, [5000, 6000, 3000, 6000][i]])) {
    assert.equal(gate.handle(a, event), true);
    await setImmediate();
    assert.equal(gate.handle(b, event), true);
    await setImmediate();
    time += duration - 1;
    assert.equal(gate.handle(a, event), false, event);
    time += 1;
    assert.equal(gate.handle(a, event), true);
    await setImmediate();
  }
  assert.deepEqual(played.map(({ text }) => text), [pokeText, pokeText, pokeText, shakeCryText, shakeCryText, shakeCryText]);
  assert.ok(played.every(({ physicalFeedback }) => physicalFeedback));
  assert.deepEqual(updates.map(({ emotion }) => emotion), [
    'poke_angry', 'poke_angry', 'poke_angry', 'fall_cry', 'fall_cry', 'fall_cry',
    'neutral', 'neutral', 'neutral', 'fall_cry', 'fall_cry', 'fall_cry',
  ]);
});

test('tips and recovery are synchronous and silent; only an idle legacy dizzy tip needs an emotion correction', () => {
  for (const emotion of ['fall_dizzy', 'fall_cry', undefined]) {
    const frames = [], spoken = [];
    const stage = createStageHub();
    const device = { id: 'a', conn: { readyState: 'closed', sendJson: (msg) => frames.push(msg) } };
    let busy = false;
    const gate = createPhysicalInteraction({
      stage, isBusy: () => busy, speakToDevice: (...args) => spoken.push(args), now: () => 0,
    });
    assert.equal(gate.handle(device, 'fall_tipped', emotion), false);
    device.conn.readyState = 'open';
    device.replyPlayback = true;
    assert.equal(gate.handle(device, 'fall_tipped', emotion), false);
    device.replyPlayback = false;
    busy = true;
    assert.equal(gate.handle(device, 'fall_tipped', emotion), false);
    assert.equal(stage.getState().kind, 'idle');
    busy = false;
    assert.equal(gate.handle(device, 'fall_tipped', emotion), true);
    assert.equal(gate.handle(device, 'fall_tipped', 'fall_dizzy'), false);
    assert.deepEqual(spoken, []);
    assert.deepEqual(stage.getState().subtitle, fallSubtitle);
    busy = true;
    assert.equal(gate.handle(device, 'fall_recovered'), false);
    assert.deepEqual(stage.getState().subtitle, fallSubtitle);
    busy = false;
    assert.equal(gate.handle(device, 'fall_recovered'), true);
    assert.deepEqual(spoken, []);
    assert.equal(stage.getState().kind, 'idle');
    assert.deepEqual(stage.getState().subtitle, { author: '', text: '', emotion: 'neutral', seatNumber: 0 });
    assert.deepEqual(frames, emotion === 'fall_dizzy' ? [{ type: 'llm', emotion: 'fall_cry' }] : []);
  }
});

test('recovery clears only the matching fall subtitle, never a different view or a newer subtitle', () => {
  const device = { id: 'a', supportedEmotions: new Set(), conn: { readyState: 'open', sendJson: assert.fail } };
  for (const kind of ['music', 'camera', 'homework', 'werewolf']) {
    const stage = createStageHub();
    stage.show({ kind, title: 'keep' });
    const gate = createPhysicalInteraction({ stage, isBusy: () => false, speakToDevice: assert.fail });
    gate.handle(device, 'fall_tipped', 'fall_dizzy');
    assert.deepEqual(stage.getState().subtitle, fallSubtitle);
    gate.handle(device, 'fall_recovered');
    assert.equal(stage.getState().kind, kind);
    assert.equal(stage.getState().title, 'keep');
    assert.equal(stage.getState().subtitle.text, '');
  }
  const stage = createStageHub();
  const gate = createPhysicalInteraction({ stage, isBusy: () => false, speakToDevice: assert.fail });
  gate.handle(device, 'fall_tipped');
  gate.handle({ ...device, id: 'b' }, 'fall_recovered');
  assert.deepEqual(stage.getState().subtitle, fallSubtitle);
  stage.updateSubtitle({ author: 'StackChan', text: 'next' });
  gate.handle(device, 'fall_recovered');
  assert.equal(stage.getState().subtitle.text, 'next');
});

test('changing the shake visual cannot bypass the cooldown; legacy shakes still cry', async () => {
  const device = { id: 'a', conn: { readyState: 'open' } };
  const played = [];
  let time = 0;
  const gate = createPhysicalInteraction({
    now: () => time, isBusy: () => false,
    async speakToDevice(_device, text, { shouldStart }) { if (shouldStart()) played.push(text); },
  });
  assert.equal(gate.handle(device, 'hard_shake', 'fall_dizzy'), true);
  await setImmediate();
  time += 5999;
  assert.equal(gate.handle(device, 'hard_shake', 'fall_cry'), false);
  time++;
  assert.equal(gate.handle(device, 'hard_shake'), true);
  await setImmediate();
  assert.equal(played.at(-1), shakeCryText);
  assert.equal(gate.handle(device, 'hard_shake', 'fall_dizzy'), false);
});

test('busy, no-longer-current and stale queued feedback cannot claim the speaker', async () => {
  const old = { id: 'a', conn: { readyState: 'open' } };
  const current = { ...old };
  let busy = true, time = 0;
  const starts = [];
  const gate = createPhysicalInteraction({
    now: () => time, isBusy: () => busy,
    speakToDevice(_device, _text, { shouldStart, signal }) {
      const { promise, resolve } = Promise.withResolvers();
      starts.push({ signal, claim: () => { const allowed = shouldStart(); resolve(); return allowed; } });
      return promise;
    },
  });
  assert.equal(gate.handle(old, 'screen_poke'), false);
  assert.equal(starts.length, 0);
  busy = false;
  assert.equal(gate.handle(old, 'screen_poke'), true);
  assert.equal(gate.handle(old, 'fall_tipped'), false, 'no second request queued');
  busy = true;
  assert.equal(starts[0].claim(), false, 'conversation won the queue race');
  await setImmediate();
  busy = false;
  assert.equal(gate.handle(old, 'screen_poke'), true);
  gate.disconnect(old);
  assert.equal(starts[1].signal.aborted, true);
  assert.equal(starts[1].claim(), false);
  assert.equal(gate.handle(current, 'screen_poke'), true);
  gate.disconnect(old);
  assert.equal(starts[2].signal.aborted, false, 'stale close cannot evict new connection');
  time += 5000;
  assert.equal(starts[2].claim(), false, 'expired packet did not produce delayed speech');
});

async function openPhysicalGateway(t, synthesize) {
  const gateway = createStackChanGateway({
    env: {}, host: '127.0.0.1', port: 0, defaultSessionId: 'physical',
    streamingAsr: false, lanPresenceProbe: false, onnxVoiceprint: false, thinkingCue: false,
    asrTelemetryFile: 'off', sessionStateFile: '', downlinkPacing: false,
    speechProvider: { configured: true, getProvider: () => 'azure', getTtsProvider: () => 'azure', synthesize },
    logger: { info() {}, warn() {}, error() {} },
  });
  const address = await gateway.start();
  t.after(() => gateway.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws?deviceId=physical-ws`);
  t.after(() => ws.close());
  await once(ws, 'open');
  const received = new Map();
  const waiters = new Map();
  const frames = [];
  ws.addEventListener('message', ({ data }) => {
    if (typeof data !== 'string') { frames.push(data); return; }
    const frame = JSON.parse(data);
    frames.push(frame);
    const key = frame.type === 'tts' ? `${frame.physical_feedback ? 'physical' : 'tts'}:${frame.state}`
      : frame.type === 'llm' ? `llm:${frame.emotion}` : frame.type;
    received.set(key, frame);
    waiters.get(key)?.(frame);
  });
  const waitFor = (key) => received.has(key) ? Promise.resolve(received.get(key))
    : new Promise((resolve) => waiters.set(key, resolve));
  const send = (payload) => ws.send(JSON.stringify(payload));
  return { gateway, frames, waitFor, send };
}

test('the device WebSocket advertises and routes physical events only after hello and outside dictation', { timeout: 5000 }, async (t) => {
  const utterances = [];
  const { gateway, frames, waitFor, send } = await openPhysicalGateway(t, async (text) => {
    utterances.push(text);
    return { audio: null };
  });
  send({ type: 'device_event', event: 'screen_poke' });
  send({ type: 'hello', version: 2, features: { emotions: ['fall_cry', 'fall_dizzy'] } });
  assert.equal((await waitFor('hello')).features.stackchan_device_events, true);
  send({ type: 'listen', state: 'start', mode: 'manual' });
  send({ type: 'device_event', event: 'hard_shake' });
  send({ type: 'device_event', event: 'fall_tipped', emotion: 'fall_dizzy' });
  send({ type: 'abort' });
  send({ type: 'device_event', event: 'fall_tipped', emotion: 'fall_dizzy' });
  const correction = await waitFor('llm:fall_cry');
  assert.deepEqual(gateway.getStageState().subtitle, fallSubtitle);
  assert.equal(gateway.getStatus().connectedDevices[0].listening, false);
  send({ type: 'device_event', event: 'fall_recovered' });
  send({ type: 'device_event', event: 'screen_poke' });
  assert.equal((await waitFor('physical:stop')).physical_feedback, true);
  assert.deepEqual(utterances, [pokeText]);
  assert.deepEqual(frames.slice(frames.indexOf(correction)), [
    { type: 'llm', emotion: 'fall_cry' },
    { type: 'tts', state: 'start', physical_feedback: true },
    { type: 'tts', state: 'stop', physical_feedback: true },
  ]);
});

for (const [event, emotion, text] of spokenReactions) {
  test(`WebSocket ${event} ${emotion} uses the same local line for TTS and Stage`, { timeout: 5000 }, async (t) => {
    const utterances = [];
    const { gateway, frames, waitFor, send } = await openPhysicalGateway(t, async (line) => {
      utterances.push(line);
      return { audio: null };
    });
    send({ type: 'hello', version: 2 });
    await waitFor('hello');
    send({ type: 'device_event', event, emotion, text: 'untrusted', deviceId: 'other' });
    await waitFor('physical:stop');
    assert.deepEqual(utterances, [text]);
    assert.deepEqual(gateway.getStageState().subtitle, { author: 'StackChan', text, emotion, seatNumber: 0 });
    const start = frames.indexOf(await waitFor('physical:start'));
    assert.deepEqual(frames.slice(start), [
      { type: 'tts', state: 'start', physical_feedback: true },
      { type: 'tts', state: 'stop', physical_feedback: true },
    ]);
  });
}

for (const mode of ['auto', 'realtime', 'manual', 'abort', 'alert']) {
  test(`physical feedback yields to ${mode} while its synthesis is still pending`, { timeout: 5000 }, async (t) => {
    const pending = Promise.withResolvers();
    const synthStarted = Promise.withResolvers();
    const packet = Buffer.from([0x78, 0xaa]);
    const audio = packOpusPacketsToOgg([packet], { frameDurationMs: 20 });
    t.after(() => pending.resolve({ audio }));
    const { gateway, frames, waitFor, send } = await openPhysicalGateway(t, (text) => {
      if (text.startsWith('哼')) { synthStarted.resolve(); return pending.promise; }
      return Promise.resolve({ audio: null });
    });
    send({ type: 'hello', version: 1, audio_params: { frame_duration: 20 } });
    await waitFor('hello');
    send({ type: 'device_event', event: 'screen_poke' });
    await Promise.all([waitFor('physical:start'), synthStarted.promise]);

    if (mode === 'abort') send({ type: 'abort' });
    else if (mode !== 'alert') send({ type: 'listen', state: 'start', mode });
    if (mode !== 'alert') {
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        const status = gateway.getStatus();
        if (mode === 'abort' ? status.lastDiagnostics.lastAbortReason === 'device_abort'
          : status.connectedDevices[0]?.listening && status.connectedDevices[0]?.mode === mode) break;
        await delay(10);
      }
      assert.equal(mode === 'abort' ? gateway.getStatus().lastDiagnostics.lastAbortReason
        : gateway.getStatus().connectedDevices[0]?.listening, mode === 'abort' ? 'device_abort' : true);
    }

    let next;
    if (mode === 'alert') next = gateway.speak({ text: '下一句。', physicalFeedback: true });
    assert.equal((await waitFor('physical:stop')).interrupt, true);
    if (!next) {
      if (mode !== 'abort') send({ type: 'abort' }); // End dialog focus before requesting an alert.
      next = gateway.speak({ text: '下一句。' });
    }
    assert.equal((await next).spokenSentences, 1, 'the next utterance did not wait for cancelled synthesis');
    await waitFor('tts:stop');
    assert.ok(frames.some((frame) => frame.type === 'tts' && frame.state === 'start' && !frame.physical_feedback));
    pending.resolve({ audio });
    for (let i = 0; i < 3; i++) await setImmediate();
    assert.equal(frames.filter((frame) => frame.physical_feedback && frame.state === 'stop').length, 1);
    assert.ok(frames.every((frame) => !(frame instanceof Blob) && !(frame instanceof ArrayBuffer)), 'no late physical packets');
  });
}

test('interrupting active physical audio stops once and drops the remaining Opus packets', async () => {
  const frames = [];
  const controller = new AbortController();
  const packet = Buffer.from([0x78, 0xaa]);
  const device = { audioFormat: 'opus', audioFrameDurationMs: 20, usesStackChanFrames: false, conn: {
    readyState: 'open', sendJson: (msg) => frames.push(msg),
    sendBinary: (data) => { frames.push(data); controller.abort(); },
  } };
  await speakToDevice(device, '哼！', {
    audio: packOpusPacketsToOgg([packet, packet, packet], { frameDurationMs: 20 }),
    signal: controller.signal, physicalFeedback: true, downlinkPacing: false, ttsStartSubtitleDelayMs: 0,
  });
  assert.deepEqual(frames, [
    { type: 'tts', state: 'start', physical_feedback: true },
    packet,
    { type: 'tts', state: 'stop', physical_feedback: true, interrupt: true },
  ]);
});

test('the gateway build includes the physical event handler', () => {
  const payload = JSON.parse(zlib.gunzipSync(buildGatewayBundle().buffer));
  assert.match(payload.files['src/physicalInteraction.mjs'], /export function createPhysicalInteraction/);
});
