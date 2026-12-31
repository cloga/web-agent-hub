import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createAudioFocusManager } from '../src/audioFocus.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { createStageHub } from '../src/stageHub.mjs';
import { renderStageCss, renderStageJs } from '../src/stagePage.mjs';
import { formatMusicScreenBanner, resolveMusicSourceLabel } from '../src/stageMusicFragment.mjs';

function buildMinimalOggOpusPage(packetPayload = Buffer.from([0xf8, 0xff, 0xfe, 0x01])) {
  const segCount = 1;
  const header = Buffer.alloc(27 + segCount);
  header.write('OggS', 0, 'ascii');
  header[4] = 0; // version
  header[5] = 0x02; // BOS
  header[26] = segCount;
  header[27] = packetPayload.length;
  return Buffer.concat([header, packetPayload]);
}

function createFakeOggSpawn({ keepOpen = true } = {}) {
  const children = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      child.stdout.end();
      child.emit('close', 0, 'SIGTERM');
    };
    children.push(child);
    setImmediate(() => {
      // Emit OpusHead, OpusTags, and one audio packet
      const head = buildMinimalOggOpusPage(Buffer.from('OpusHead01234567890', 'ascii'));
      const tags = buildMinimalOggOpusPage(Buffer.from('OpusTags01234567', 'ascii'));
      const pkt = buildMinimalOggOpusPage(Buffer.from([0xf8, 0x11, 0x22, 0x33, 0x44]));
      child.stdout.write(Buffer.concat([head, tags, pkt]));
      if (!keepOpen) child.stdout.end();
    });
    return child;
  };
  return { spawnImpl, children };
}

test('formatMusicScreenBanner and resolveMusicSourceLabel format source, title, and artist', () => {
  assert.equal(resolveMusicSourceLabel({ source: 'netease' }), '网易云音乐');
  assert.equal(resolveMusicSourceLabel({ source: 'ytdlp', sourcePlatform: 'bilibili' }), '哔哩哔哩');
  assert.equal(resolveMusicSourceLabel({ source: 'ytdlp', sourcePlatform: 'youtube' }), 'YouTube');
  assert.equal(resolveMusicSourceLabel({ kind: 'local' }), '本地音乐');

  assert.equal(
    formatMusicScreenBanner({ title: '晴天', artists: '周杰伦', source: 'netease' }),
    '♪ 晴天 · 周杰伦 [网易云]',
  );
  assert.equal(
    formatMusicScreenBanner({ title: '稻香', artists: 'Jay', source: 'ytdlp', sourcePlatform: 'bilibili' }),
    '♪ 稻香 · Jay [B站]',
  );
});

test('musicPlayer arms device.onReplyPlayback for unified barge-in, sends music screen banner, and stops cleanly on pause', async () => {
  const playbackEvents = [];
  const sentJson = [];
  const stateUpdates = [];
  const device = {
    id: 'sc-music-1',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    conn: {
      readyState: 'open',
      sendJson: (m) => sentJson.push(m),
      sendBinary: () => {},
    },
    onReplyPlayback: (started) => playbackEvents.push(started),
  };
  const devices = new Map([['sc-music-1', device]]);
  const audioFocus = createAudioFocusManager();
  const { spawnImpl } = createFakeOggSpawn({ keepOpen: true });

  const player = createMusicPlayer({
    devices,
    audioFocus,
    pacing: false,
    spawnImpl,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    httpImpl: {
      get: (_opts, cb) => {
        const req = new EventEmitter();
        req.destroy = () => {};
        setImmediate(() => {
          const res = new PassThrough();
          res.statusCode = 200;
          res.headers = { 'content-type': 'audio/mpeg' };
          cb(res);
          res.end(Buffer.from([0, 1, 2, 3]));
        });
        return req;
      },
    },
    neteaseMusic: {
      isEnabled: () => true,
      getAuthStatus: () => ({ enabled: true, loggedIn: true }),
      searchAndResolve: async () => ({
        ok: true,
        track: {
          kind: 'url',
          source: 'netease',
          songId: 186016,
          title: '晴天',
          artists: '周杰伦',
          album: '叶惠美',
          durationMs: 269000,
          name: '晴天 - 周杰伦',
          input: 'http://music.example.com/song.mp3',
          urlExpiresAtMs: Date.now() + 600_000,
        },
        candidates: [],
        candidateIndex: 0,
      }),
    },
    onStateChange: (st) => stateUpdates.push(st),
  });

  const res = await player.play({ query: '晴天', deviceId: 'sc-music-1' });
  assert.equal(res.ok, true);
  assert.equal(res.track.title, '晴天');
  assert.equal(res.track.artists, '周杰伦');
  assert.equal(res.track.album, '叶惠美');
  assert.equal(res.track.durationMs, 269000);
  assert.equal(res.track.source, 'netease');

  // Wait briefly for first Opus packet to trigger tts:start + onReplyPlayback(true)
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(playbackEvents[0], true, 'music playback must arm device.onReplyPlayback(true) for barge-in');
  assert.ok(sentJson.some((m) => m.type === 'tts' && m.state === 'start'));
  assert.ok(sentJson.some((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === '♪ 晴天 · 周杰伦 [网易云]'));

  // Pause must disarm onReplyPlayback(false) and emit tts:stop
  const paused = player.pause();
  assert.equal(paused.ok, true);
  assert.equal(paused.state, 'paused');
  assert.equal(playbackEvents.at(-1), false);
  assert.equal(sentJson.at(-1)?.state, 'stop');

  player.stop();
  assert.ok(stateUpdates.some((s) => s.state === 'playing' && s.track?.artists === '周杰伦'));
  assert.equal(stateUpdates.at(-1)?.state, 'idle');
});

test('stageHub.updateMusic projects music player state and stagePage includes music player UI', () => {
  const stage = createStageHub();
  const res = stage.updateMusic({
    state: 'playing',
    positionMs: 42000,
    track: {
      kind: 'url',
      source: 'netease',
      title: '晴天',
      artists: '周杰伦',
      album: '叶惠美',
      durationMs: 269000,
      name: '晴天 - 周杰伦',
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.state.kind, 'music');
  assert.equal(res.state.music.track.title, '晴天');
  assert.equal(res.state.music.track.artists, '周杰伦');
  assert.equal(res.state.music.track.album, '叶惠美');
  assert.equal(res.state.music.track.sourcePlatform, 'netease');

  // Stopping music returns Stage to idle
  const cleared = stage.updateMusic({ state: 'idle', track: null });
  assert.equal(cleared.state.kind, 'idle');
  assert.equal(cleared.state.music, null);

  const css = renderStageCss();
  const js = renderStageJs();
  assert.ok(css.includes('.music-disc'));
  assert.ok(css.includes('.music-source-pill'));
  assert.ok(js.includes('renderMusic'));
  assert.ok(js.includes('stage.music_control'));
  assert.ok(js.includes('网易云音乐'));
  assert.ok(js.includes('哔哩哔哩'));
});
