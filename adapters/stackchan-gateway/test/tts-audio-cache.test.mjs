import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { createTtsAudioCache, ttsCacheKey } from '../src/ttsAudioCache.mjs';
import { STATIC_PHRASES } from '../src/staticPhrases.mjs';
import { PHYSICAL_PHRASES } from '../src/physicalInteraction.mjs';
import { createThinkingCueController, THINKING_CUE_PHRASES, TOOL_CUE_PHRASES, SLOW_PROGRESS_CUE_PHRASE } from '../src/thinkingCue.mjs';
import { createNetworkAlertController, OFFLINE_ALERT_PHRASES } from '../src/networkAlert.mjs';
import { createGatewayAudioRuntime } from '../src/gatewayAudioRuntime.mjs';
import { createSpeechProvider } from '../src/speech.mjs';

const stop = '小车已停车。';
const light = '已发送车灯指令。';
const low = '小车电量不足，已拒绝行驶。';
const opus = { audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60, mcpSupported: true };
const packets = [Buffer.from([0xff, 1, 2]), Buffer.from([0xf8, 4, 0])];
const logger = { debug() {}, warn() {}, info() {} };
function fixture(t, env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'cache');
  const calls = [], encodes = [], sent = [], states = [];
  const device = { ...opus, usesStackChanFrames: false, conn: {
    readyState: 'open', sendBinary: b => sent.push(b), sendJson: m => states.push(m),
  } };
  let voice = 'A';
  const speechProvider = {
    configured: true, getTtsProvider: () => 'mock', getVoice: () => voice,
    setProvider(_, opts) { voice = opts.voice; return { ok: true }; },
    async synthesize(text) { calls.push([text, voice]); return { audio: Buffer.from('RIFF0000WAVE') }; },
  };
  const audioCodec = { async encodeAudioToOpus(_, opts) { encodes.push(opts); return packets; } };
  const opts = { speechProvider, audioCodec, env: { STACKCHAN_TTS_CACHE_DIR: dir, ...env }, logger };
  const open = (overrides = {}) => createTtsAudioCache({ ...opts, ...overrides });
  const runtime = () => createGatewayAudioRuntime({ ...opts, devices: new Map([['sc', device]]),
    options: { streamingAsr: false, onnxVoiceprint: false }, sessionRouter: {}, getHardwareCtrl: () => null,
    getVolume: () => 67, downlinkPacing: false });
  return { dir, calls, encodes, device, sent, states, speechProvider, audioCodec, open, runtime };
}

test('catalog warms only pokes and shakes alongside cues, listen transitions and rover acknowledgements', () => {
  assert.deepEqual(PHYSICAL_PHRASES, [
    '哼！轻一点嘛，别弹我！', '呜呜，晃得我好难受，轻一点嘛！', '哎呀呀，晃得我头好晕，轻一点哦！',
  ]);
  const expected = [...PHYSICAL_PHRASES, ...Object.values(THINKING_CUE_PHRASES).flat(), ...Object.values(TOOL_CUE_PHRASES),
    SLOW_PROGRESS_CUE_PHRASE, ...Object.values(OFFLINE_ALERT_PHRASES), '好的，我先进入待机，有事叫你好小智就行。',
    '好，我先旁听不插嘴，叫我再聊。', '好嘞，我回来了，你说吧。', stop, light, low, '小车暂时无法连接。'];
  assert.deepEqual([...STATIC_PHRASES].sort(), expected.sort());
  assert.ok(Object.isFrozen(STATIC_PHRASES));
});

test('canonical digest resolves auto, model and voice; separates language, prosody and software gain only', () => {
  const caps = { defaultProvider: 'azure', providers: { azure: { defaultVoice: 'zh-CN-TestNeural', ttsModel: 'v3' } } };
  const speechProvider = { getTtsProvider: () => 'auto', getCachedCapabilities: () => caps, getSpeed: () => 1.2, getPitch: () => -2 };
  const key = (opts = {}) => ttsCacheKey(` ${stop}\n`, { speechProvider, device: opus, volume: 43, ...opts });
  const json = { schemaVersion: 1, provider: 'azure', model: 'v3', voice: 'zh-CN-TestNeural', lang: 'zh-CN', style: '', speed: 1.2, pitch: -2,
    audioProfile: { format: 'opus', sampleRate: 16000, channels: 1, frameDurationMs: 60, swVolume: 100 }, text: stop };
  const base = createHash('sha256').update(JSON.stringify(json)).digest('hex');
  assert.equal(key(), base);
  assert.equal(key({ volume: 0 }), base);
  for (const synthOpts of [{ provider: 'mock' }, { voice: 'en-US-JennyNeural' }, { lang: 'en-US' }, { style: 'happy' }, { rate: '-2%' }, { speed: 1.4 }, { pitch: 0 }]) {
    assert.notEqual(key({ synthOpts }), base);
  }
  for (const delta of [{ audioFormat: 'wav' }, { audioSampleRate: 24000 }, { audioChannels: 2 }, { audioFrameDurationMs: 20 }, { mcpSupported: false }]) {
    assert.notEqual(key({ device: { ...opus, ...delta } }), base);
  }
  caps.providers.azure.ttsModel = 'v4';
  assert.notEqual(key(), base);
  const azure = (ttsVoice, sttLanguage) => key({ speechProvider: createSpeechProvider({ provider: 'azure', ttsVoice, sttLanguage }) });
  assert.notEqual(azure('A', 'en'), azure('B', 'en'));
  assert.notEqual(azure('A', 'en'), azure('A', 'zh'));
});

test('private atomic packet packs survive A → B → A and restart; selective clear and sanitized stats', async t => {
  const f = fixture(t);
  const c = f.open();
  const say = () => c.prepare(stop, { device: f.device });
  await say();
  assert.deepEqual((await say()).preparedPackets, packets);
  f.speechProvider.setProvider('', { voice: 'B' });
  await say();
  f.speechProvider.setProvider('', { voice: 'A' });
  const reboot = f.open();
  assert.deepEqual((await reboot.prepare(stop)).preparedPackets, packets);
  assert.equal(f.calls.length, 2);
  assert.equal(f.encodes.length, 2);
  assert.equal(c.getStats().memHits, 1);
  const files = fs.readdirSync(f.dir);
  assert.equal(files.length, 2);
  assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
  for (const name of files) {
    assert.match(name, /^[0-9a-f]{64}\.opuspack$/);
    const file = path.join(f.dir, name);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const buf = fs.readFileSync(file);
    assert.equal(buf.toString('ascii', 0, 4), 'STTC');
    assert.equal(buf[4], 1);
    assert.equal(buf.readUInt32BE(5), 2);
    assert.ok(buf.includes(packets[0]) && !buf.includes(stop));
  }
  reboot.clear({ voice: 'B' });
  assert.deepEqual(reboot.getStats(), { enabled: true, memEntries: 1, diskEntries: 1,
    diskBytes: fs.statSync(path.join(f.dir, fs.readdirSync(f.dir)[0])).size,
    hits: 1, memHits: 0, diskHits: 1, misses: 0, prewarmed: 0, evictions: 1, errors: 0 });
  reboot.clear({ all: true });
  assert.deepEqual(fs.readdirSync(f.dir), []);
  assert.equal(reboot.getStats().memEntries, 0);
});

test('bad magic/version/count/length, bit rot, trailing or missing bytes and vanished files all refill', async t => {
  const f = fixture(t);
  await f.open().prepare(stop);
  const file = path.join(f.dir, fs.readdirSync(f.dir)[0]);
  const good = fs.readFileSync(file);
  for (const corrupt of [b => b.fill(0, 0, 4), b => b.fill(2, 4, 5), b => b.fill(255, 5, 9), b => b.fill(0, 9, 11),
    b => b.fill(7, 12, 13), b => b.subarray(0, -1), b => b.subarray(0, 4), b => Buffer.concat([b, b])]) {
    fs.writeFileSync(file, corrupt(Buffer.from(good)));
    const c = f.open();
    const before = f.calls.length;
    assert.deepEqual((await c.prepare(stop)).preparedPackets, packets);
    assert.equal(f.calls.length, before + 1);
    assert.ok(c.getStats().errors > 0);
    assert.equal(f.open().getStats().diskEntries, 1);
  }
  const c = f.open();
  fs.unlinkSync(file);
  assert.deepEqual((await c.prepare(stop)).preparedPackets, packets);
  assert.equal(c.getStats().diskHits, 0);
});

test('LRUs honor recency, disk bytes, entry counts and hard age even on memory hits', async t => {
  let time = Date.now();
  const f = fixture(t, { STACKCHAN_TTS_CACHE_MAX_MEM_ENTRIES: '1', STACKCHAN_TTS_CACHE_MAX_DISK_ENTRIES: '2', STACKCHAN_TTS_CACHE_MAX_AGE_DAYS: '1' });
  const c = f.open({ now: () => ++time });
  for (const s of [stop, light, stop, low, stop]) await c.prepare(s);
  assert.equal(c.getStats().diskHits, 2);
  assert.equal(c.getStats().memEntries, 1);
  assert.equal(c.getStats().diskEntries, 2);
  await c.prepare(light);
  assert.equal(f.calls.length, 4);
  time += 86_400_001;
  await c.prepare(light);
  assert.equal(f.calls.length, 5);
  const tiny = f.open({ env: { STACKCHAN_TTS_CACHE_DIR: f.dir, STACKCHAN_TTS_CACHE_MAX_DISK_BYTES: '16' } });
  await tiny.prepare(stop);
  assert.equal(tiny.getStats().diskBytes, 0);
  assert.equal(fs.readdirSync(f.dir).length, 0);
});

test('single flight isolates cancellation, rejects failed results, and clear prevents in-flight repopulation', async t => {
  const f = fixture(t);
  const c = f.open();
  const ready = Promise.withResolvers();
  const synth = f.speechProvider.synthesize;
  f.speechProvider.synthesize = async text => { await ready.promise; return synth(text); };
  const abort = new AbortController();
  const first = c.prepare(stop, { signal: abort.signal });
  const second = c.prepare(stop);
  abort.abort();
  assert.equal((await first).preparedPackets, null);
  ready.resolve();
  assert.deepEqual((await second).preparedPackets, packets);
  assert.equal(f.calls.length, 1);
  assert.equal(f.encodes.length, 1);
  f.speechProvider.synthesize = async () => { throw new Error('unavailable'); };
  await assert.rejects(c.prepare(light), /unavailable/);
  f.speechProvider.synthesize = synth;
  const pending = c.prepare(light);
  c.clear({ all: true });
  await pending;
  assert.equal(c.getStats().diskEntries + c.getStats().memEntries, 0);
  await c.prepare(light);
  assert.equal(f.calls.length, 3);
});

test('no dynamic disk persistence without a strict opt-in; disk errors degrade to memory without sensitive logs', async t => {
  const f = fixture(t);
  const c = f.open();
  const text = '我的名字是 Alice，手机号 12345。';
  await c.prepare(text, { cacheable: 'true' });
  assert.equal(c.getStats().diskEntries, 0);
  await c.prepare(`批准的${text}`, { cacheable: true });
  assert.equal(c.getStats().diskEntries, 1);
  const log = [];
  const bad = f.open({ cacheDir: path.join(f.dir, fs.readdirSync(f.dir)[0], 'Alice'), logger: { warn: s => log.push(s) } });
  await bad.prepare(light);
  await bad.prepare(light);
  assert.equal(bad.getStats().memHits, 1);
  assert.ok(bad.getStats().errors && log.length);
  assert.doesNotMatch(JSON.stringify([bad.getStats(), log]), /Alice|12345|车灯/);
});

test('bounded prewarm shares jobs, tolerates provider failure and never warms arbitrary text', async t => {
  const f = fixture(t, { STACKCHAN_TTS_PREWARM_CONCURRENCY: '2' });
  const c = f.open();
  let active = 0, peak = 0;
  const synth = f.speechProvider.synthesize;
  f.speechProvider.synthesize = async text => {
    peak = Math.max(peak, ++active);
    await tick();
    --active;
    if (text === stop) throw new Error('429');
    return synth(text);
  };
  await Promise.all([c.prewarm([...STATIC_PHRASES, '私人会话']), c.prewarm([light, low])]);
  assert.equal(peak, 2);
  assert.equal(f.calls.length, STATIC_PHRASES.length - 1);
  assert.equal(c.getStats().prewarmed, f.calls.length);
  assert.ok(f.calls.every(([s]) => STATIC_PHRASES.includes(s)));
});

test('rollback skips both tiers and warming; no hidden cue map survives', async t => {
  for (const value of ['false', '0', 'OFF']) {
    const f = fixture(t, { STACKCHAN_TTS_CACHE: value });
    const runtime = f.runtime();
    await runtime.warmOfflineAlertCues();
    await runtime.warmThinkingCues();
    assert.equal(f.calls.length, 0);
    for (let n = 0; n < 2; n++) await runtime.speakToDevice(f.device, stop, { ttsStartSubtitleDelayMs: 0 });
    assert.equal(f.calls.length, 2);
    assert.equal(f.encodes.length, 2);
    assert.equal(fs.existsSync(f.dir), false);
    assert.equal(runtime.ttsAudioCache.getStats().enabled, false);
  }
});

test('runtime warms current voice and reuses it after switching back; physical hits bypass streaming and encoding', async t => {
  const f = fixture(t);
  const runtime = f.runtime();
  await runtime.warmOfflineAlertCues();
  assert.deepEqual(new Set(f.calls.map(([s]) => s)), new Set(STATIC_PHRASES));
  const total = f.calls.length;
  let streamed = 0;
  f.speechProvider.synthesizeStream = async () => { ++streamed; return null; };
  f.audioCodec.createPcmStreamEncoder = () => { throw new Error('must not stream cached lines'); };
  for (const line of PHYSICAL_PHRASES) {
    const res = await runtime.speakToDevice(f.device, line, { physicalFeedback: true, ttsStartSubtitleDelayMs: 0 });
    assert.equal(res.sentPackets, 2);
  }
  assert.equal(streamed, 0);
  assert.deepEqual(f.sent.slice(0, 2), packets);
  assert.ok(f.states.every(x => x.physical_feedback));
  assert.equal(f.calls.length, total);
  assert.equal(f.encodes.length, total);
  runtime.setSpeechProvider('mock', { voice: 'B' });
  await tick();
  assert.ok(f.calls.some(([, voice]) => voice === 'B'), 'successful voice change schedules work without an explicit warm request');
  await runtime.warmOfflineAlertCues();
  runtime.setSpeechProvider('mock', { voice: 'A' });
  await runtime.warmOfflineAlertCues();
  assert.equal(f.calls.length, 2 * total);
  await runtime.speakToDevice(f.device, '普通对话内容。', { ttsStartSubtitleDelayMs: 0 });
  assert.equal(streamed, 1);
  assert.equal(runtime.ttsAudioCache.getStats().diskEntries, total * 2);
});

test('prewarm off keeps read-through, does not cache supplied audio or accept public persistence flags', async t => {
  const f = fixture(t, { STACKCHAN_TTS_PREWARM: 'false' });
  const runtime = f.runtime();
  await runtime.warmOfflineAlertCues();
  assert.equal(f.calls.length, 0);
  const opts = { ttsStartSubtitleDelayMs: 0 };
  await runtime.speakToDevice(f.device, stop, { ...opts, audio: Buffer.from('RIFF0000WAVE') });
  assert.equal(runtime.ttsAudioCache.getStats().diskEntries, 0);
  await runtime.speakToDevice(f.device, stop, opts);
  await runtime.speakToDevice(f.device, stop, opts);
  assert.equal(f.calls.length, 1);
  assert.equal(f.encodes.length, 2);
  await runtime.speak({ ...opts, text: '会话中临时生成的名字 Alice。', cacheable: true, skipStageSubtitle: true });
  assert.equal(runtime.ttsAudioCache.getStats().diskEntries, 1);
  const reboot = f.runtime();
  const replay = await reboot.speakToDevice(f.device, stop, opts);
  assert.equal(replay.sentPackets, 2);
  assert.equal(reboot.ttsAudioCache.getStats().diskHits, 1);
  assert.equal(f.calls.length, 2);
  assert.equal(f.encodes.length, 3);
});

test('a known voice can replay disk hits without a configured synthesizer but never synthesize misses', async t => {
  const f = fixture(t);
  await f.open().prepare(stop);
  f.speechProvider.configured = false;
  const runtime = f.runtime();
  const say = text => runtime.speakToDevice(f.device, text, { ttsStartSubtitleDelayMs: 0 });
  assert.equal((await say(stop)).sentPackets, packets.length);
  assert.equal((await say(light)).sentPackets, 0);
  assert.equal((await say('普通对话内容。')).sentPackets, 0);
  assert.deepEqual(f.sent, packets);
  assert.equal(f.calls.length, 1);
  assert.equal(f.encodes.length, 1);
});

test('offline boot fallback cannot substitute another known voice, speed or software gain', async t => {
  const f = fixture(t);
  const { offline } = OFFLINE_ALERT_PHRASES;
  await f.open().prepare(offline);
  f.speechProvider.configured = false;
  const c = f.open();
  assert.deepEqual(await c.lookup(offline), packets);
  assert.equal(await c.lookup(offline, { synthOpts: { speed: 1.2 } }), null);
  f.speechProvider.setProvider('', { voice: 'B' });
  assert.equal(c.has(offline), false);
  assert.equal(await c.lookup(offline), null);
  const unknown = f.open({ speechProvider: { configured: false } });
  assert.deepEqual(await unknown.lookup(offline), packets);
  assert.equal(await unknown.lookup(offline, { device: { ...opus, mcpSupported: false }, volume: 0 }), null);
});

test('a mistaken directory setting cannot change permissions on unrelated files or their parent', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.dir);
  fs.chmodSync(f.dir, 0o755);
  fs.writeFileSync(path.join(f.dir, 'other-data'), 'unrelated');
  const c = f.open();
  await c.prepare(stop);
  assert.equal(fs.statSync(f.dir).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(f.dir), ['other-data']);
  assert.equal(c.getStats().memEntries, 1);
});

test('a provider fallback or a failed transcode is never reusable as the requested voice', async t => {
  const f = fixture(t);
  const c = f.open();
  const synth = f.speechProvider.synthesize;
  const encode = f.audioCodec.encodeAudioToOpus;
  f.speechProvider.synthesize = async text => ({ ...await synth(text), provider: 'azure' });
  await c.prepare(stop);
  f.speechProvider.synthesize = synth;
  f.audioCodec.encodeAudioToOpus = async () => [];
  assert.equal((await c.prepare(stop)).preparedPackets, null);
  assert.equal(c.getStats().memEntries + c.getStats().diskEntries, 0);
  f.audioCodec.encodeAudioToOpus = encode;
  await c.prepare(stop);
  assert.equal(f.calls.length, 3);
  assert.equal(c.getStats().diskEntries, 1);
});

test('restart respects disk recency and refuses mismatched filenames; directory symlinks degrade to memory', async t => {
  const f = fixture(t, { STACKCHAN_TTS_CACHE_MAX_DISK_ENTRIES: '2' });
  let clock = Date.now();
  const c = f.open({ now: () => clock });
  await c.prepare(stop);
  await c.prepare(low);
  clock += 5000;
  await c.prepare(stop);
  const next = f.open();
  await next.prepare(light);
  assert.ok(next.has(stop) && !next.has(low));
  const [a, b] = fs.readdirSync(f.dir).map(name => path.join(f.dir, name));
  fs.copyFileSync(a, b);
  const reopened = f.open();
  await reopened.prepare(stop);
  await reopened.prepare(light);
  assert.equal(reopened.getStats().diskHits, 1);
  assert.equal(reopened.getStats().misses, 1);
  fs.symlinkSync(f.dir, `${f.dir}-link`);
  const linked = f.open({ cacheDir: `${f.dir}-link` });
  await linked.prepare(stop);
  assert.equal(linked.getStats().diskEntries, 0);
  assert.equal(linked.getStats().memEntries, 1);
});

test('thinking and offline controllers share the same packets but never cross software volumes or voices', async t => {
  const f = fixture(t);
  const c = f.open();
  f.device.mcpSupported = false;
  let volume = 33;
  const opts = { ...f, ttsAudioCache: c, enabled: true, downlinkPacing: false, getVolume: () => volume, getDevices: () => [f.device], logger };
  const cue = createThinkingCueController(opts);
  const alert = createNetworkAlertController(opts);
  await c.prewarm(STATIC_PHRASES, { device: f.device, volume });
  await cue.warmUp({ device: f.device, volume });
  await alert.warmUp({ device: f.device, volume });
  assert.equal(f.calls.length, STATIC_PHRASES.length);
  volume = 0;
  await cue.warmUp({ device: f.device, volume });
  assert.equal(f.encodes.at(-1).volume, 0);
  assert.equal(alert.getState().cachedCues.offline, false);
  volume = 33;
  assert.equal(alert.getState().cachedCues.offline, true);
  f.speechProvider.setProvider('', { voice: 'B' });
  assert.equal(alert.getState().cachedCues.offline, false);
});
