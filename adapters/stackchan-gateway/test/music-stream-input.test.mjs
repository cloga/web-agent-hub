import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { feedMusicStream } from '../src/musicStreamInput.mjs';

test('remote input uses backpressure for unknown, oversized, and understated responses', async () => {
  for (const contentLength of [null, 3, 2]) {
    const stream = new PassThrough();
    const output = [], release = [];
    const stdin = new Writable({ highWaterMark: 1, write(chunk, _encoding, done) {
      output.push(chunk.toString());
      release.push(done);
    } });
    const input = feedMusicStream({ stream, contentLength }, stdin, {
      signal: new AbortController().signal, maxBufferedTrackBytes: 2,
    });
    stream.write('a');
    stream.write('b');
    stream.end('c');
    await setImmediate();
    assert.equal(stream.isPaused(), true);
    assert.equal(stream.readableLength, contentLength === 2 ? 1 : 2);
    for (const prefix of ['a', 'ab', 'abc']) {
      assert.equal(output.join(''), prefix);
      release.shift()();
      await setImmediate();
    }
    assert.equal(stdin.writableFinished, true);
    assert.equal(input.error, null);
  }
});

test('incomplete upstream close keeps its cause; downstream close releases a blocked source', async () => {
  for (const action of ['incomplete', 'aborted', 'decoder-close']) {
    const stream = Object.assign(new PassThrough(), { complete: false });
    const stdin = new Writable({ highWaterMark: 1, write() {} });
    const input = feedMusicStream({ stream, contentLength: 1 }, stdin, {
      signal: new AbortController().signal, maxBufferedTrackBytes: 10,
    });
    stream.write('a');
    await setImmediate();
    if (action === 'incomplete') stream.end();
    else if (action === 'aborted') {
      stream.emit('aborted');
      stream.destroy(new Error('CDN connection reset'));
    } else stdin.destroy();
    await setImmediate();
    if (action === 'decoder-close') assert.equal(input.error, null);
    else assert.match(input.error?.message, action === 'aborted' ? /CDN connection reset/ : /closed before completion/);
    assert.equal(stream.destroyed, true);
    stdin.destroy();
  }
});

test('switching and stopping during an active CDN read do not report aborts or retry', { timeout: 2_000 }, async (t) => {
  const responses = [], warnings = [];
  const device = { id: 'test', conn: { readyState: 'open', sendJson() {} } };
  const player = createMusicPlayer({
    getTargetDevice: () => device, pacing: false, logger: { warn: (message) => warnings.push(message) },
    httpImpl: { get({ signal }, onResponse) {
      const stream = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-length': '10' } });
      responses.push(stream);
      signal.addEventListener('abort', () => stream.destroy(new Error('aborted')), { once: true });
      queueMicrotask(() => onResponse(stream));
      return new EventEmitter();
    } },
    spawnImpl: () => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.kill = () => { child.emit('close', null, 'SIGTERM'); };
      return child;
    },
  });
  t.after(() => player.stop());
  const play = (track) => player.play({ url: `http://93.184.216.34/${track}.mp3` });
  await play('first');
  const first = player.waitForIdle();
  await setImmediate();
  responses[0].write('partial');
  await play('second');
  await first;
  assert.equal(responses[0].destroyed, true);
  assert.equal(player.getStatus().state, 'playing');
  const second = player.waitForIdle();
  await setImmediate();
  responses[1].write('partial');
  player.stop();
  await second;
  assert.equal(responses[1].destroyed, true);
  assert.equal(player.getStatus().lastError, null);
  assert.deepEqual(warnings, []);
  assert.equal(responses.length, 2);
});
