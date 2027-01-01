import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { packOpusPacketsToOgg } from '../src/audioCodec.mjs';
import { AUDIO_CHANNELS, createAudioFocusManager } from '../src/audioFocus.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';

const song = (id) => ({ id, title: `Song ${id}`, name: `Song ${id}`, artists: `Singer ${id}` });
const url = (id) => `https://cdn.example.org/${id}`;
const resolved = (id) => ({ ok: true, url: url(id), expiresAtMs: Infinity });
const catalog = (id) => ({
  ok: true, candidates: [song(1), song(2), song(3)],
  track: { ...song(id), songId: id, input: url(id), source: 'netease', kind: 'url', urlExpiresAtMs: Infinity },
});

function gate() {
  const entered = Promise.withResolvers(), done = Promise.withResolvers();
  return { entered: entered.promise, resolve: done.resolve, reject: done.reject,
    wait(signal) { entered.resolve(signal); return done.promise; } };
}

function fixture(t, { failingPath, ytdlpMedia, lookupImpl } = {}) {
  const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-prep-'));
  for (const name of ['one.mp3', 'two.mp3']) fs.writeFileSync(path.join(musicDir, name), 'fixture');
  const audioFocus = createAudioFocusManager();
  const device = { id: 'speaker', conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
  const children = [], warnings = [], played = [];
  const neteaseMusic = {
    isEnabled: () => true,
    searchAndResolve: async () => catalog(1),
    resolveSongUrl: async (id) => resolved(id),
  };
  const player = createMusicPlayer({
    prefsFile: null, musicDir, neteaseMusic, ytdlpMedia, audioFocus, getTargetDevice: () => device,
    maxAutoTracks: 3, pacing: false, logger: { warn: (warning) => warnings.push(warning) },
    lookupImpl: lookupImpl || (async () => [{ address: '93.184.216.34', family: 4 }]),
    onStateChange: (state) => { if (state.state === 'playing') played.push(state.track.name); },
    httpsImpl: { get(opts, cb) {
      const stream = Object.assign(new PassThrough(), { statusCode: opts.path === failingPath ? 403 : 200, headers: {} });
      queueMicrotask(() => { cb(stream); stream.end('audio'); });
      return new EventEmitter();
    } },
    spawnImpl() {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.kill = () => { child.emit('close', null, 'SIGTERM'); };
      children.push(child);
      return child;
    },
  });
  t.after(() => { player.stop(); fs.rmSync(musicDir, { recursive: true, force: true }); });
  function eof() {
    const run = player.waitForIdle();
    const child = children.at(-1);
    child.stdout.end(packOpusPacketsToOgg([Buffer.from([0x78, 0xab])], { frameDurationMs: 60 }));
    child.exitCode = 0;
    child.emit('close', 0);
    return run;
  }
  function request(action) {
    const user = gate();
    const expected = { play: 9, next: 2, prev: 3 }[action];
    if (action === 'play') neteaseMusic.searchAndResolve = (_, { signal }) => user.wait(signal);
    else neteaseMusic.resolveSongUrl = (_, { signal }) => user.wait(signal);
    const result = player[action]({ query: 'replacement' });
    return {
      entered: user.entered,
      async finish() {
        user.resolve(action === 'play' ? catalog(expected) : resolved(expected));
        const res = await result;
        assert.equal(res.ok, true, res.error);
        assert.equal(res.track.songId, expected);
        assert.equal(res.lastError, null);
        assert.deepEqual(warnings, []);
        return res.state;
      },
    };
  }
  return { player, neteaseMusic, audioFocus, eof, request, played, warnings };
}

for (const action of ['play', 'next', 'prev']) {
  for (const phase of ['advance', 'source fallback']) {
    test(`${action} supersedes ${phase} without old focus teardown cancelling the user`, { timeout: 2500 }, async (t) => {
      const auto = gate();
      const fallback = phase === 'source fallback';
      const { player, neteaseMusic, eof, request, audioFocus } = fixture(t, fallback ? {
        failingPath: '/1', ytdlpMedia: { isEnabled: () => true,
          searchAndResolve: (_, { signal, discovery }) => discovery ? { ok: false } : auto.wait(signal) },
      } : {});
      neteaseMusic.resolveSongUrl = (_, { signal }) => auto.wait(signal);
      await player.play({ query: 'seed' });
      const run = fallback ? player.waitForIdle() : eof();
      const autoSignal = await auto.entered;
      const user = request(action);
      const userSignal = await user.entered;
      auto.resolve({ ok: false, error: 'obsolete' });
      await run;
      assert.ok(autoSignal.aborted);
      assert.equal(userSignal.aborted, false);
      assert.equal(player.getStatus().lastError, null);
      assert.equal(await user.finish(), 'playing');
      assert.equal(audioFocus.getForeground()?.channel, AUDIO_CHANNELS.CONTENT);
    });
  }
}

for (const action of ['play', 'next']) {
  for (const source of ['local', 'remote']) {
    test(`${source} EOF does not overtake pending user ${action}`, { timeout: 2500 }, async (t) => {
      const { player, eof, request, played, neteaseMusic } = fixture(t);
      const local = source === 'local';
      await player.play(local ? { index: 0 } : { query: 'seed' });
      const handoff = gate();
      const localNext = local && action === 'next';
      const user = localNext ? player.next({}, { beforePlayback: () => handoff.wait() }) : request(action);
      if (localNext) await handoff.entered;
      else await user.entered;
      neteaseMusic.resolveSongUrl = async (id) => resolved(id);
      await eof();
      assert.equal(played.length, 1);
      if (localNext) {
        handoff.resolve({ ok: true });
        const res = await user;
        assert.equal(res.state, 'playing', res.error);
        assert.equal(res.trackIndex, 1);
      } else assert.equal(await user.finish(), 'playing');
    });
  }
}

for (const channel of [AUDIO_CHANNELS.DIALOG, AUDIO_CHANNELS.ALERT]) {
  test(`user lookup survives ${channel} preemption and plays once upon release`, async (t) => {
    const { player, request, audioFocus, played } = fixture(t);
    await player.play({ query: 'seed' });
    const user = request('play');
    const signal = await user.entered;
    const focus = audioFocus.acquire(channel, { owner: 'interrupt' });
    assert.equal(signal.aborted, false);
    assert.equal(await user.finish(), 'paused_by_focus');
    assert.equal(audioFocus.getForeground().channel, channel);
    focus.release();
    assert.equal(player.getStatus().state, 'playing');
    assert.deepEqual(played, ['Song 1', 'Song 9']);
  });
}

test('retiring an older user lookup cannot clear a newer one or let EOF claim it', async (t) => {
  const { player, neteaseMusic, request, eof, played } = fixture(t);
  await player.play({ query: 'seed' });
  const stale = gate();
  neteaseMusic.searchAndResolve = (_, { signal }) => stale.wait(signal);
  const first = player.play({ query: 'old' });
  const staleSignal = await stale.entered;
  const latest = request('play');
  await latest.entered;
  stale.resolve(catalog(4));
  assert.ok(staleSignal.aborted);
  assert.equal((await first).code, 'PLAYBACK_SUPERSEDED');
  await eof();
  assert.equal(await latest.finish(), 'playing');
  assert.deepEqual(played, ['Song 1', 'Song 9']);
});

test('a cancelled provider rejection cannot become a playback error', async (t) => {
  const { player, neteaseMusic, request, eof, warnings } = fixture(t);
  const auto = gate();
  neteaseMusic.resolveSongUrl = (_, { signal }) => auto.wait(signal);
  await player.play({ query: 'seed' });
  const run = eof();
  await auto.entered;
  const user = request('play');
  await user.entered;
  auto.reject(new Error('cancelled provider'));
  await run;
  assert.deepEqual(warnings, []);
  assert.equal(await user.finish(), 'playing');
});

test('play supersedes automatic skip after a queued track fails before audio', async (t) => {
  const { player, neteaseMusic, eof, request } = fixture(t, { failingPath: '/2' });
  const auto = gate();
  neteaseMusic.resolveSongUrl = (id, { signal }) => id === 2 ? resolved(id) : auto.wait(signal);
  await player.play({ query: 'seed' });
  await eof();
  const signal = await auto.entered;
  const run = player.waitForIdle();
  const user = request('play');
  await user.entered;
  assert.equal(signal.aborted, true);
  auto.resolve({ ok: false });
  await run;
  assert.equal(player.getStatus().lastError, null);
  assert.equal(await user.finish(), 'playing');
});

test('an obsolete resume handoff cannot restart a newer user selection', async (t) => {
  const { player, request, played } = fixture(t);
  await player.play({ query: 'seed' });
  player.pause();
  const handoff = gate();
  const resume = player.resume({ beforePlayback: () => handoff.wait() });
  await handoff.entered;
  const user = request('play');
  await user.entered;
  assert.equal(await user.finish(), 'playing');
  handoff.resolve({ ok: true });
  assert.equal((await resume).code, 'PLAYBACK_SUPERSEDED');
  assert.deepEqual(played, ['Song 1', 'Song 9']);
});

for (const action of ['pause', 'stop', 'handleDeviceDisconnect']) {
  test(`${action} aborts a pending user source lookup`, async (t) => {
    const { player, neteaseMusic, played } = fixture(t);
    await player.play({ query: 'seed' });
    const pending = gate();
    neteaseMusic.searchAndResolve = (_, { signal }) => pending.wait(signal);
    const result = player.play({ query: 'new song' });
    const signal = await pending.entered;
    player[action]();
    assert.equal(signal.aborted, true);
    pending.resolve(catalog(9));
    assert.equal((await result).code, 'PLAYBACK_SUPERSEDED');
    assert.deepEqual(played, ['Song 1']);
  });
}

for (const input of [{ url: url(1) }, { query: 'seed' }]) {
  test(`stop during ${Object.keys(input)[0]} validation wins over stale DNS errors`, async (t) => {
    const dns = gate();
    const { player, played } = fixture(t, { lookupImpl: () => dns.wait() });
    const result = player.play(input);
    await dns.entered;
    player.stop();
    dns.resolve([{ address: '127.0.0.1', family: 4 }]);
    assert.equal((await result).code, 'PLAYBACK_SUPERSEDED');
    assert.deepEqual(played, []);
  });
}

test('stop cancels a pending handoff before its failure is reported', async (t) => {
  const { player } = fixture(t);
  const handoff = gate();
  const result = player.play({ index: 0 }, { beforePlayback: () => handoff.wait() });
  await handoff.entered;
  player.stop();
  handoff.resolve({ ok: false, code: 'TV_HANDOFF_FAILED' });
  assert.equal((await result).code, 'PLAYBACK_SUPERSEDED');
  await setImmediate();
  assert.equal(player.getStatus().state, 'idle');
});
