import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { createAudioFocusManager, AUDIO_CHANNELS } from '../src/audioFocus.mjs';
import { packOpusPacketsToOgg } from '../src/audioCodec.mjs';
import {
  createOggOpusDemuxer,
  createMusicPlayer,
  buildFfmpegMusicArgs,
  openValidatedPublicStream,
  resolveSafeMusicTrackPath,
  validatePublicStreamUrl,
  isBlockedIpAddress,
  FFMPEG_LOCAL_PROTOCOL_WHITELIST,
  FFMPEG_PIPE_PROTOCOL_WHITELIST,
} from '../src/musicPlayer.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { executeConnectorCommand } from '../src/hubConnectorCommands.mjs';
import { forwardControlToDrainingChild } from '../src/supervisorDrain.mjs';
import { MCP_TOOLS, createHttpControlClient, createStackChanMcpServer } from '../src/mcpServer.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';
import { createHardwareController } from '../src/deviceSpeaker.mjs';
import { executePhotoPoseCommand, hasActivePhotoPose } from '../src/photoPose.mjs';

function makeMockDevice(id = 'dev-music-1') {
  const jsonFrames = [];
  const binaryFrames = [];
  return {
    id,
    protocolVersion: 1,
    usesStackChanFrames: false,
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    downlinkPackets: 0,
    conn: {
      readyState: 'open',
      sendJson: (msg) => jsonFrames.push(msg),
      sendBinary: (buf) => binaryFrames.push(Buffer.from(buf)),
    },
    jsonFrames,
    binaryFrames,
  };
}

function makeFakeChildProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    proc.stdin.destroy();
    proc.stdout.destroy();
    proc.emit('close', 0);
  };
  return proc;
}

function serveRemoteMusic(responses, requests = []) {
  return {
    get(options, onResponse) {
      const req = new EventEmitter();
      requests.push(options.path);
      queueMicrotask(() => onResponse(responses.shift()));
      return req;
    },
  };
}

test('remote HTTP headers end the connect deadline; only read idle can interrupt the body', { timeout: 4_000 }, async (t) => {
  let response;
  const server = http.createServer((req, res) => {
    if (req.url === '/no-headers') return;
    response = res;
    res.writeHead(200, { 'Content-Length': '2' }).flushHeaders();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const httpImpl = { get: (opts, callback) => http.get({ ...opts, hostname: '127.0.0.1', port: server.address().port }, callback) };
  const url = 'http://93.184.216.34/audio.mp3';
  const opened = await openValidatedPublicStream(url, { httpImpl, timeoutMs: 120, streamIdleTimeoutMs: 1_500 });
  assert.equal(opened.ok, true);
  const received = (async () => {
    const chunks = [];
    for await (const chunk of opened.stream) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  })();
  received.catch(() => {}); // Assert the rejection after the connect deadline has elapsed.
  await delay(180);
  response.end('ok');
  assert.equal(await received, 'ok');
  assert.equal(opened.contentLength, 2);

  const stalled = await openValidatedPublicStream(url, { httpImpl, streamIdleTimeoutMs: 50 });
  assert.equal(stalled.ok, true);
  assert.match((await once(stalled.stream, 'error'))[0].message, /upstream stream idle timeout/i);
  const noHeaders = await openValidatedPublicStream('http://93.184.216.34/no-headers', { httpImpl, timeoutMs: 50 });
  assert.match(noHeaders.error, /upstream request timeout/i);
});

test('bounded remote input starts on its first chunk and drains the source while stdin is blocked', { timeout: 2_000 }, async (t) => {
  const upstream = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-length': '3' } });
  const child = makeFakeChildProcess();
  const writes = [];
  let release;
  child.stdin = new Writable({ highWaterMark: 1, write(chunk, _encoding, done) {
    writes.push(chunk.toString());
    if (writes.length === 1) release = done;
    else done();
  } });
  const player = createMusicPlayer({
    getTargetDevice: () => makeMockDevice(), httpImpl: serveRemoteMusic([upstream]), spawnImpl: () => child,
  });
  t.after(() => player.stop());
  await player.play({ url: 'http://93.184.216.34/audio.mp3' });
  upstream.write('a');
  await setImmediate();
  assert.deepEqual(writes, ['a']);
  upstream.write('b');
  upstream.end('c');
  await setImmediate();
  assert.equal(upstream.readableEnded, true);
  assert.deepEqual(writes, ['a']);
  release();
  await setImmediate();
  assert.equal(writes.join(''), 'abc');
  assert.equal(child.stdin.writableFinished, true);
});

test('truncated NetEase streams refresh before resuming, then surface the upstream cause at exhaustion', { timeout: 2_000 }, async (t) => {
  const responses = Array.from({ length: 3 }, () => Object.assign(new PassThrough(), {
    statusCode: 200, headers: { 'content-length': '8' }, complete: true,
  }));
  const requests = [], songIds = [], runs = [], warnings = [], playback = [];
  const device = Object.assign(makeMockDevice(), { onReplyPlayback: (active) => playback.push(active) });
  const audioFocus = createAudioFocusManager();
  const player = createMusicPlayer({
    getTargetDevice: () => device, audioFocus, httpImpl: serveRemoteMusic([...responses], requests), pacing: false,
    maxStreamRetries: 2, streamRetryDelaysMs: [0, 0], logger: { warn: (message) => warnings.push(message) },
    neteaseMusic: { isEnabled: () => true, resolveSongUrl: async (id) => {
      songIds.push(id);
      return { ok: true, url: `http://93.184.216.34/audio-${songIds.length}.mp3`, expiresAtMs: Infinity };
    } },
    spawnImpl: (_bin, args) => {
      const child = makeFakeChildProcess();
      runs.push(args);
      child.stdout.write(packOpusPacketsToOgg([Buffer.from([0x78, 0xaa])], { frameDurationMs: 60 }));
      child.stdin.resume();
      child.stdin.once('finish', () => {
        child.stderr.end('Invalid data found when processing input');
        child.stdout.end();
        setImmediate().then(() => child.emit('close', 9));
      });
      return child;
    },
  });
  t.after(() => player.stop());
  await player.play({ songId: 42 });
  const finished = player.waitForIdle();
  for (const [index, response] of responses.entries()) {
    while (requests.length <= index && player.isActive()) await delay(1);
    assert.equal(requests.length, index + 1, 'advance to the next request only through retry');
    assert.equal(player.getStatus().lastError, null);
    assert.equal(audioFocus.getForeground()?.channel, AUDIO_CHANNELS.CONTENT);
    response.end(index < 2 ? 'abc' : 'abcdefgh');
  }
  await finished;
  assert.deepEqual(songIds, [42, 42, 42]);
  assert.deepEqual(requests, ['/audio-1.mp3', '/audio-2.mp3', '/audio-3.mp3']);
  assert.deepEqual(runs.slice(1).map((args) => args[args.indexOf('-ss') + 1]), ['0.060', '0.120']);
  assert.deepEqual(playback, [true, false, true, false, true, false]);
  assert.equal(warnings.length, 1);
  assert.match(player.getStatus().lastError, /^Upstream stream truncated \(3\/8 bytes\); ffmpeg exited with code 9; Invalid data/);
});

function makeTempMusicDir() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-music-test-'));
  const musicDir = path.join(base, 'music');
  fs.mkdirSync(musicDir, { recursive: true });
  fs.writeFileSync(path.join(musicDir, '01-alpha.mp3'), Buffer.from('ID3fake1'));
  fs.writeFileSync(path.join(musicDir, '02-beta.ogg'), Buffer.from('OggSfake2'));
  fs.writeFileSync(path.join(musicDir, 'notes.txt'), 'not audio');
  const outsideFile = path.join(base, 'secret.mp3');
  fs.writeFileSync(outsideFile, Buffer.from('ID3secret'));
  return { base, musicDir, outsideFile };
}

test('createOggOpusDemuxer incrementally extracts Opus packets from fragmented chunks without buffering whole stream', () => {
  const rawPackets = [
    Buffer.from([0x78, 0x01, 0x02, 0x03]),
    Buffer.from([0x78, 0x04, 0x05, 0x06, 0x07]),
    Buffer.from([0x78, 0x08, 0x09]),
  ];
  const ogg = packOpusPacketsToOgg(rawPackets, { sampleRate: 16000, channels: 1, frameDurationMs: 60 });
  const demuxer = createOggOpusDemuxer();

  const extracted = [];
  // Feed tiny 7-byte slices to verify cross-chunk page reassembly.
  for (let i = 0; i < ogg.length; i += 7) {
    extracted.push(...demuxer.push(ogg.subarray(i, Math.min(ogg.length, i + 7))));
  }
  assert.equal(extracted.length, rawPackets.length);
  for (let i = 0; i < rawPackets.length; i += 1) {
    assert.deepEqual(extracted[i], rawPackets[i]);
  }
});

test('createMusicPlayer streams Opus packets incrementally before EOF with tts:start/tts:stop frames', async () => {
  const { base, musicDir } = makeTempMusicDir();
  try {
    const device = makeMockDevice();
    const devices = new Map([[device.id, device]]);
    const audioFocus = createAudioFocusManager();
    const spawned = [];
    const child = makeFakeChildProcess();

    const player = createMusicPlayer({
      musicDir,
      audioFocus,
      devices,
      pacing: false,
      spawnImpl: (bin, args) => {
        spawned.push({ bin, args, child });
        return child;
      },
    });

    const playRes = await player.play({ track: '01-alpha.mp3' });
    assert.equal(playRes.ok, true);
    assert.equal(playRes.state, 'playing');
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].args.includes('-protocol_whitelist'));
    assert.equal(spawned[0].args[spawned[0].args.indexOf('-protocol_whitelist') + 1], FFMPEG_LOCAL_PROTOCOL_WHITELIST);

    const ogg = packOpusPacketsToOgg([Buffer.from([0x78, 0xaa]), Buffer.from([0x78, 0xbb])], { frameDurationMs: 60 });
    // Push first half before EOF and verify packets arrive immediately (streaming, not buffered).
    child.stdout.write(ogg);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(device.binaryFrames.length, 2, 'packets must stream before stdout EOF');
    assert.deepEqual(device.jsonFrames[0], { type: 'tts', state: 'start' });
    assert.equal(player.getStatus().positionMs, 120);

    // End stream cleanly -> tts:stop emitted, advances to 02-beta.ogg or stops cleanly.
    const secondChild = makeFakeChildProcess();
    const playerSingle = createMusicPlayer({
      musicDir,
      audioFocus,
      devices,
      pacing: false,
      spawnImpl: () => secondChild,
    });
    player.stop();
    await playerSingle.play({ track: '02-beta.ogg' });
    secondChild.stdout.end(packOpusPacketsToOgg([Buffer.from([0x78, 0xcc])], { frameDurationMs: 60 }));
    secondChild.emit('close', 0);
    await playerSingle.waitForIdle();
    assert.equal(playerSingle.getStatus().state, 'idle');
    assert.ok(device.jsonFrames.some((m) => m.type === 'tts' && m.state === 'stop'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

for (const legacy of [false, true]) {
  test(`first music packet replaces a ${legacy ? 'legacy' : 'native'} photo pose without an expiry write`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { base, musicDir } = makeTempMusicDir();
    const device = makeMockDevice(`music-photo-${legacy}`);
    device.supportedEmotions = legacy ? new Set() : null;
    const hardwareCtrl = createHardwareController();
    const child = makeFakeChildProcess();
    const player = createMusicPlayer({ musicDir, getTargetDevice: () => device, pacing: false, spawnImpl: () => child });
    t.after(() => { player.stop(); fs.rmSync(base, { recursive: true, force: true }); });
    await executePhotoPoseCommand({ device, hardwareCtrl, rng: () => 0, speakToDevice: async () => {} });
    const handoff = device.jsonFrames.length;
    assert.equal((await player.play({ track: '01-alpha.mp3' })).ok, true);
    assert.equal(hasActivePhotoPose(device), true, 'preparing a track does not replace the pose yet');

    child.stdout.write(packOpusPacketsToOgg([Buffer.from([0x78, 0xaa])], { frameDurationMs: 60 }));
    await setImmediate();
    assert.equal(device.binaryFrames.length, 1);
    const frames = device.jsonFrames.slice(handoff);
    const start = frames.findIndex((msg) => msg.type === 'tts' && msg.state === 'start');
    assert.equal(hasActivePhotoPose(device), false);
    assert.ok(start >= 0);
    assert.ok(frames.slice(0, start).some(({ type, emotion }) => type === 'llm' && emotion === 'neutral'));
    if (legacy) assert.ok(frames.slice(0, start).some((msg) => msg.state === 'sentence_start' && !msg.text.trim()));
    assert.match(frames[start + 1].text, /alpha/i);
    const snapshot = device.jsonFrames.length;
    t.mock.timers.tick(5000);
    assert.equal(device.jsonFrames.length, snapshot);
    assert.equal(player.getStatus().state, 'playing');
  });
}

test('a replaced music stream cannot send tts:stop into the new playback', async (t) => {
  const { base, musicDir } = makeTempMusicDir();
  const device = makeMockDevice();
  const child = makeFakeChildProcess();
  const player = createMusicPlayer({ musicDir, getTargetDevice: () => device, pacing: false, spawnImpl: () => child });
  t.after(() => { player.stop(); fs.rmSync(base, { recursive: true, force: true }); });
  assert.equal((await player.play({ track: '02-beta.ogg' })).ok, true);
  child.stdout.write(packOpusPacketsToOgg([Buffer.from([0x78, 0xaa])], { frameDurationMs: 60 }));
  await setImmediate();
  assert.equal(device.binaryFrames.length, 1);
  assert.ok(device._musicPlayToken);
  device._musicPlayToken = null; // Gateway onReplyPlayback clears the old token when new speech starts.
  const snapshot = device.jsonFrames.length;
  child.stdout.end();
  child.emit('close', 0);
  await player.waitForIdle();
  assert.equal(device.jsonFrames.length, snapshot);
});

test('AudioFocus preemption pauses ffmpeg and resumes with -ss breakpoint seek when focus returns', async () => {
  const { base, musicDir } = makeTempMusicDir();
  try {
    const device = makeMockDevice();
    const devices = new Map([[device.id, device]]);
    const audioFocus = createAudioFocusManager();
    const runs = [];

    const player = createMusicPlayer({
      musicDir,
      audioFocus,
      devices,
      pacing: false,
      spawnImpl: (_bin, args) => {
        const child = makeFakeChildProcess();
        runs.push({ args, child });
        return child;
      },
    });

    await player.play({ track: '01-alpha.mp3' });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].args.includes('-ss'), false);

    // Emit 5 Opus packets (5 * 60ms = 300ms elapsed).
    const fivePackets = Array.from({ length: 5 }, (_, i) => Buffer.from([0x78, i + 1]));
    runs[0].child.stdout.write(packOpusPacketsToOgg(fivePackets, { frameDurationMs: 60 }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(player.getStatus().positionMs, 300);

    // Preempt with DIALOG channel -> music pauses & kills ffmpeg, preserving 300ms breakpoint.
    const dialog = audioFocus.acquire(AUDIO_CHANNELS.DIALOG, { owner: 'voice-turn' });
    assert.equal(runs[0].child.killed, true);
    assert.equal(player.getStatus().state, 'paused_by_focus');
    assert.equal(player.getStatus().positionMs, 300);
    assert.equal(player.isActive(), true);

    // Release DIALOG -> music automatically resumes with `-ss 0.300`.
    dialog.release('turn_done');
    assert.equal(runs.length, 2);
    const ssIdx = runs[1].args.indexOf('-ss');
    assert.ok(ssIdx >= 0, 'resumed ffmpeg must pass -ss seek argument');
    assert.equal(runs[1].args[ssIdx + 1], '0.300');
    assert.equal(player.getStatus().state, 'playing');

    // User-paused music must NOT auto-resume after ALERT preempts and releases.
    player.pause();
    assert.equal(player.getStatus().state, 'paused');
    const alert = audioFocus.acquire(AUDIO_CHANNELS.ALERT, { owner: 'reminder' });
    alert.release('alert_done');
    assert.equal(runs.length, 2, 'user-paused music must stay paused after alert finishes');
    assert.equal(player.getStatus().state, 'paused');

    player.stop();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Layer-1 voice commands parse and execute music play/pause/resume/next/prev/stop cleanly', async () => {
  const { base, musicDir } = makeTempMusicDir();
  try {
    assert.deepEqual(parseLayer1VoiceCommand('放首歌'), { matched: true, command: 'music', type: 'music', action: 'play' });
    assert.deepEqual(parseLayer1VoiceCommand('播放音乐'), { matched: true, command: 'music', type: 'music', action: 'play' });
    assert.deepEqual(parseLayer1VoiceCommand('听音乐'), { matched: true, command: 'music', type: 'music', action: 'play' });
    assert.deepEqual(parseLayer1VoiceCommand('暂停音乐'), { matched: true, command: 'media', type: 'media', action: 'pause' });
    assert.deepEqual(parseLayer1VoiceCommand('停止播放'), { matched: true, command: 'music', type: 'music', action: 'stop' });
    assert.deepEqual(parseLayer1VoiceCommand('继续播放'), { matched: true, command: 'media', type: 'media', action: 'resume' });
    assert.deepEqual(parseLayer1VoiceCommand('下一首'), { matched: true, command: 'media', type: 'media', action: 'skip' });
    assert.deepEqual(parseLayer1VoiceCommand('切歌'), { matched: true, command: 'media', type: 'media', action: 'skip' });
    assert.deepEqual(parseLayer1VoiceCommand('上一首'), { matched: true, command: 'music', type: 'music', action: 'prev' });

    const device = makeMockDevice();
    const devices = new Map([[device.id, device]]);
    const audioFocus = createAudioFocusManager();
    const player = createMusicPlayer({
      musicDir,
      audioFocus,
      devices,
      pacing: false,
      spawnImpl: () => makeFakeChildProcess(),
    });

    const spoken = [];
    const speakStub = async (_dev, text) => { spoken.push(text); };
    const musicOutput = { control: player.control, getStatus: () => ({ activeOutput: player.getStatus().state === 'idle' ? 'idle' : 'stackchan' }) };

    assert.equal(await executeLayer1VoiceCommand(parseLayer1VoiceCommand('放首歌'), {
      device, audioFocus, musicOutput, speakToDevice: speakStub,
    }), true);
    assert.equal(player.getStatus().track?.name, '01-alpha.mp3');

    assert.equal(await executeLayer1VoiceCommand(parseLayer1VoiceCommand('下一首'), {
      device, audioFocus, musicOutput, speakToDevice: speakStub,
    }), true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(player.getStatus().track?.name, '02-beta.ogg');

    assert.equal(await executeLayer1VoiceCommand(parseLayer1VoiceCommand('停止播放'), {
      device, audioFocus, musicOutput, speakToDevice: speakStub,
    }), true);
    assert.equal(player.getStatus().state, 'idle');
    assert.ok(spoken.some((s) => s.includes('01-alpha.mp3')));
    assert.ok(spoken.some((s) => s.includes('停止播放音乐')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('resolveSafeMusicTrackPath rejects path traversal, symlink escapes, null bytes, and non-audio files', () => {
  const { base, musicDir, outsideFile } = makeTempMusicDir();
  try {
    const valid = resolveSafeMusicTrackPath(musicDir, '01-alpha.mp3');
    assert.equal(valid.ok, true);
    assert.equal(valid.name, '01-alpha.mp3');

    assert.equal(resolveSafeMusicTrackPath(musicDir, '../secret.mp3').ok, false);
    assert.equal(resolveSafeMusicTrackPath(musicDir, outsideFile).ok, false);
    assert.equal(resolveSafeMusicTrackPath(musicDir, '01-alpha.mp3\0.txt').ok, false);
    assert.equal(resolveSafeMusicTrackPath(musicDir, 'notes.txt').ok, false);

    // Symlink escape test (skip only if OS denies symlink creation without privilege).
    const linkPath = path.join(musicDir, 'escape-link.mp3');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, linkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const escaped = resolveSafeMusicTrackPath(musicDir, 'escape-link.mp3');
      assert.equal(escaped.ok, false);
      assert.match(escaped.error, /escape|traversal/i);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('validatePublicStreamUrl and isBlockedIpAddress strictly reject SSRF targets and allow public HTTPS streams', async () => {
  // Direct IP checks
  for (const blocked of [
    '127.0.0.1', '127.255.0.1', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    '10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.10',
    '169.254.169.254', 'fe80::1', 'fc00::1', 'fd12:3456::1', '0.0.0.0', '::',
  ]) {
    assert.equal(isBlockedIpAddress(blocked), true, `expected ${blocked} to be blocked`);
  }
  assert.equal(isBlockedIpAddress('93.184.216.34'), false);
  assert.equal(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946'), false);

  // URL scheme & hostname rejections
  assert.equal((await validatePublicStreamUrl('file:///etc/passwd')).ok, false);
  assert.equal((await validatePublicStreamUrl('rtsp://example.com/live')).ok, false);
  assert.equal((await validatePublicStreamUrl('http://localhost/stream.mp3')).ok, false);
  assert.equal((await validatePublicStreamUrl('http://127.0.0.1/stream.mp3')).ok, false);
  assert.equal((await validatePublicStreamUrl('http://169.254.169.254/latest/meta-data/')).ok, false);
  assert.equal((await validatePublicStreamUrl('http://192.168.1.50/radio.mp3')).ok, false);
  assert.equal((await validatePublicStreamUrl('http://[::1]/stream.mp3')).ok, false);

  // DNS rebinding / private A-record rejection
  const privateDns = await validatePublicStreamUrl('https://evil.example.com/audio.mp3', {
    lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
  });
  assert.equal(privateDns.ok, false);

  // Public DNS allowed
  const publicDns = await validatePublicStreamUrl('https://radio.example.com/stream.mp3', {
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(publicDns.ok, true);
  assert.equal(publicDns.url, 'https://radio.example.com/stream.mp3');
});

test('POST /control/music, GET /control/music, getActivityState().musicActive, MCP music_control, and GATEWAY_BUNDLE_FILES', async () => {
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/musicPlayer.mjs'), 'src/musicPlayer.mjs must be registered in GATEWAY_BUNDLE_FILES');
  assert.ok(MCP_TOOLS.some((t) => t.name === 'music_control'), 'music_control MCP tool must be registered');

  const { base, musicDir } = makeTempMusicDir();
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    musicDir,
    downlinkPacing: false,
    lanPresenceProbe: false,
    musicSpawnImpl: () => makeFakeChildProcess(),
  });
  const addr = await gateway.start();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Initially idle
    const st0 = await fetch(`${baseUrl}/control/music`).then((r) => r.json());
    assert.equal(st0.ok, true);
    assert.equal(st0.state, 'idle');
    assert.equal(st0.tracks.length, 2);
    assert.equal(gateway.getActivityState().musicActive, false);

    // Connect a mock WebSocket device via raw HTTP upgrade or test play rejection without device
    const noDev = await fetch(`${baseUrl}/control/music`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'play' }),
    });
    assert.equal(noDev.status, 400);
    const noDevBody = await noDev.json();
    assert.equal(noDevBody.ok, false);

    // Verify MCP server dispatches music_control cleanly to /control/music
    const mcpClient = createHttpControlClient({ baseUrl });
    const mcpOut = [];
    const server = createStackChanMcpServer({
      client: mcpClient,
      input: new PassThrough(),
      output: { write: (line) => mcpOut.push(JSON.parse(line)) },
    });
    await server.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'music_control', arguments: { action: 'status' } },
    }));
    assert.equal(mcpOut.length, 1);
    assert.equal(mcpOut[0].id, 42);
    const parsed = JSON.parse(mcpOut[0].result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.tracks.length, 2);

    // Connect a real WebSocket device and verify POST /control/music play/stop + getActivityState().musicActive
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?deviceId=music-ws-dev`);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const playRes = await fetch(`${baseUrl}/control/music`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'play', track: '01-alpha.mp3' }),
    });
    assert.equal(playRes.status, 200);
    const playBody = await playRes.json();
    assert.equal(playBody.ok, true);
    assert.equal(playBody.state, 'playing');
    assert.equal(gateway.getActivityState().musicActive, true);
    assert.ok(gateway.getActivityState().reasons.includes('music'));

    const stopRes = await fetch(`${baseUrl}/control/music`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'stop' }),
    });
    assert.equal(stopRes.status, 200);
    assert.equal(gateway.getActivityState().musicActive, false);
    ws.close();
  } finally {
    await gateway.stop();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Hub music_control reaches the preserved device via the draining gateway', async (t) => {
  const { base, musicDir } = makeTempMusicDir();
  const opts = {
    host: '127.0.0.1', port: 0, musicDir, downlinkPacing: false, lanPresenceProbe: false,
    controlToken: 'fixture-control', musicSpawnImpl: () => makeFakeChildProcess(),
  };
  const blue = createStackChanGateway(opts);
  const forwarded = [];
  const green = createStackChanGateway({
    ...opts,
    getPreservedDevices: () => blue.getStatus().connectedDevices.map(({ deviceId }) => ({ deviceId, connected: true, status: 'preserved' })),
    forwardToDraining: (controlPath, payload, request) => {
      forwarded.push({ controlPath, payload });
      return forwardControlToDrainingChild({ drainingBackend: blue.address(), controlPath, payload, controlToken: opts.controlToken, ...request });
    },
  });
  t.after(async () => {
    await Promise.all([green.stop(), blue.stop()]);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const { port } = await blue.start();
  const deviceId = 'robot-blue';
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=${deviceId}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  assert.equal(green.getStatus().connectedDevices[0].preservedOnDrainingChild, true);

  const control = (payload) => executeConnectorCommand('music_control', payload, green);
  const play = { action: 'play', track: '01-alpha.mp3', deviceId };
  const result = await control(play);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.state, 'playing');
  assert.equal(blue.getMusicStatus().state, 'playing');
  assert.equal(green.getMusicStatus().state, 'idle');
  assert.equal((await control({ action: 'status' })).state, 'playing');
  assert.equal((await control({ action: 'stop', deviceId })).ok, true);
  assert.equal(blue.getMusicStatus().state, 'idle');

  assert.equal((await control({ ...play, __drainForwarded: true })).ok, false);
  assert.equal((await control({ ...play, deviceId: 'unknown' })).ok, false);
  assert.deepEqual(forwarded, [
    { controlPath: '/control/music', payload: play },
    { controlPath: '/control/music', payload: { action: 'status' } },
    { controlPath: '/control/music', payload: { action: 'stop', deviceId } },
  ]);
});

test('buildFfmpegMusicArgs strictly splits protocol_whitelist between local file and remote pipe:0', () => {
  const localArgs = buildFfmpegMusicArgs({ input: '/music/song.mp3', kind: 'local', seekSec: 12.5 });
  const localWlIdx = localArgs.indexOf('-protocol_whitelist');
  assert.ok(localWlIdx >= 0);
  assert.equal(localArgs[localWlIdx + 1], FFMPEG_LOCAL_PROTOCOL_WHITELIST);
  assert.equal(localArgs[localWlIdx + 1], 'file');
  assert.ok(localArgs.indexOf('-ss') < localArgs.indexOf('-i'), 'local seek should precede -i');
  assert.equal(localArgs[localArgs.indexOf('-i') + 1], '/music/song.mp3');

  const pipeArgs = buildFfmpegMusicArgs({ input: 'https://radio.example.com/stream.mp3', kind: 'url', seekSec: 4.25 });
  const pipeWlIdx = pipeArgs.indexOf('-protocol_whitelist');
  assert.ok(pipeWlIdx >= 0);
  assert.equal(pipeArgs[pipeWlIdx + 1], FFMPEG_PIPE_PROTOCOL_WHITELIST);
  assert.equal(pipeArgs[pipeWlIdx + 1], 'pipe');
  assert.equal(pipeArgs[pipeArgs.indexOf('-i') + 1], 'pipe:0');
  assert.ok(pipeArgs.indexOf('-ss') > pipeArgs.indexOf('-i'), 'pipe seek must follow -i pipe:0');
  assert.equal(pipeArgs[pipeArgs.indexOf('-ss') + 1], '4.250');
});

test('openValidatedPublicStream pins validated IP, follows public 302 redirects, and rejects SSRF redirects', async () => {
  const seenRequests = [];
  const lookupMap = {
    'start.example.com': [{ address: '93.184.216.34', family: 4 }],
    'cdn.example.com': [{ address: '93.184.216.35', family: 4 }],
  };
  const lookupImpl = async (host) => {
    if (!lookupMap[host]) throw new Error(`unexpected lookup: ${host}`);
    return lookupMap[host];
  };

  function makeStubClient(handler) {
    return {
      get(opts, cb) {
        const req = new EventEmitter();
        req.setTimeout = () => {};
        req.destroy = () => {};
        seenRequests.push(opts);
        queueMicrotask(() => {
          const res = handler(opts);
          cb(res);
        });
        return req;
      },
    };
  }

  // 1. Valid public 302 redirect + pinned lookup verification + TLS SNI servername
  const okClient = makeStubClient((opts) => {
    const res = new PassThrough();
    if (opts.hostname === 'start.example.com') {
      res.statusCode = 302;
      res.headers = { location: 'https://cdn.example.com/audio.mp3' };
    } else {
      res.statusCode = 200;
      res.headers = {};
      res.end('audio-bytes');
    }
    return res;
  });

  const opened = await openValidatedPublicStream('https://start.example.com/live', {
    lookupImpl,
    httpsImpl: okClient,
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.url, 'https://cdn.example.com/audio.mp3');
  assert.equal(opened.address, '93.184.216.35');
  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[0].servername, 'start.example.com');
  assert.equal(seenRequests[1].servername, 'cdn.example.com');

  // Verify pinned lookup returns exact pre-validated IP in both single and { all: true } modes.
  await new Promise((resolve, reject) => {
    seenRequests[0].lookup('start.example.com', (err, addr, fam) => {
      try {
        assert.equal(err, null);
        assert.equal(addr, '93.184.216.34');
        assert.equal(fam, 4);
        resolve();
      } catch (e) { reject(e); }
    });
  });
  await new Promise((resolve, reject) => {
    seenRequests[1].lookup('cdn.example.com', { all: true }, (err, list) => {
      try {
        assert.equal(err, null);
        assert.deepEqual(list, [{ address: '93.184.216.35', family: 4 }]);
        resolve();
      } catch (e) { reject(e); }
    });
  });
  opened.stream.destroy();

  // 2. Reject 302 redirect to AWS metadata IP 169.254.169.254
  let metadataContacted = false;
  const ssrfMetaClient = makeStubClient((opts) => {
    if (opts.hostname === '169.254.169.254') metadataContacted = true;
    const res = new PassThrough();
    res.statusCode = 302;
    res.headers = { location: 'http://169.254.169.254/latest/meta-data/' };
    return res;
  });
  const blockedMeta = await openValidatedPublicStream('https://start.example.com/redirect-meta', {
    lookupImpl,
    httpImpl: ssrfMetaClient,
    httpsImpl: ssrfMetaClient,
  });
  assert.equal(blockedMeta.ok, false);
  assert.match(blockedMeta.error, /Blocked/i);
  assert.equal(metadataContacted, false);

  // 3. Reject 302 redirect to loopback 127.0.0.1
  let loopbackContacted = false;
  const ssrfLoopbackClient = makeStubClient((opts) => {
    if (opts.hostname === '127.0.0.1') loopbackContacted = true;
    const res = new PassThrough();
    res.statusCode = 302;
    res.headers = { location: 'http://127.0.0.1:8080/internal' };
    return res;
  });
  const blockedLoopback = await openValidatedPublicStream('https://start.example.com/redirect-loopback', {
    lookupImpl,
    httpImpl: ssrfLoopbackClient,
    httpsImpl: ssrfLoopbackClient,
  });
  assert.equal(blockedLoopback.ok, false);
  assert.match(blockedLoopback.error, /Blocked/i);
  assert.equal(loopbackContacted, false);
});

test('device disconnect mid-stream kills ffmpeg, resets to idle without advancing playlist, and releases AudioFocus', async () => {
  const { base, musicDir } = makeTempMusicDir();
  try {
    // Part A: Direct unit test when device.conn.readyState closes mid-stream on track 1 of 2
    const device = makeMockDevice('dev-disc-1');
    const devices = new Map([[device.id, device]]);
    const audioFocus = createAudioFocusManager();
    const spawned = [];
    const player = createMusicPlayer({
      musicDir,
      audioFocus,
      devices,
      pacing: false,
      spawnImpl: (_bin, args) => {
        const child = makeFakeChildProcess();
        spawned.push({ args, child });
        return child;
      },
    });

    const playRes = await player.play({ track: '01-alpha.mp3' });
    assert.equal(playRes.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(player.isActive(), true);
    assert.equal(audioFocus.getForeground()?.owner, 'music');

    const pkt1 = packOpusPacketsToOgg([Buffer.from([0x78, 0x11])], { frameDurationMs: 60 });
    spawned[0].child.stdout.write(pkt1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(device.binaryFrames.length, 1);

    // Simulate socket disconnect mid-stream while ffmpeg is still producing chunks
    device.conn.readyState = 'closed';
    spawned[0].child.stdout.write(packOpusPacketsToOgg([Buffer.from([0x78, 0x22])], { frameDurationMs: 60 }));
    await player.waitForIdle();

    assert.equal(spawned[0].child.killed, true, 'ffmpeg child must be killed on disconnect');
    assert.equal(spawned.length, 1, 'must NOT advance to next track in playlist on disconnect');
    assert.equal(player.getStatus().state, 'idle');
    assert.equal(player.isActive(), false);
    assert.equal(audioFocus.getForeground(), null, 'AudioFocus must be released on disconnect');

    // Part B: End-to-end gateway WebSocket close triggers handleDeviceDisconnect -> kills child & clears musicActive
    const gwSpawned = [];
    const gateway = createStackChanGateway({
      host: '127.0.0.1',
      port: 0,
      musicDir,
      downlinkPacing: false,
      lanPresenceProbe: false,
      musicSpawnImpl: () => {
        const child = makeFakeChildProcess();
        gwSpawned.push(child);
        return child;
      },
    });
    const addr = await gateway.start();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?deviceId=music-disc-ws`);
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
      });
      const startRes = await fetch(`${baseUrl}/control/music`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'play', track: '01-alpha.mp3' }),
      });
      assert.equal(startRes.status, 200);
      assert.equal(gateway.getActivityState().musicActive, true);
      assert.equal(gwSpawned.length, 1);

      const closedP = new Promise((resolve) => ws.addEventListener('close', resolve, { once: true }));
      ws.close();
      await closedP;
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(gwSpawned[0].killed, true, 'gateway WS close must kill ffmpeg child');
      assert.equal(gateway.getMusicStatus().state, 'idle');
      assert.equal(gateway.getActivityState().musicActive, false);
    } finally {
      await gateway.stop();
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
