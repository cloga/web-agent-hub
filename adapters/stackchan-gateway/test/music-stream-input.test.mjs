import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { createMusicPlayer, isBlockedIpAddress, openValidatedPublicStream, validatePublicStreamUrl } from '../src/musicPlayer.mjs';
import { feedMusicStream, isBilibiliMediaHost } from '../src/musicStreamInput.mjs';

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

test('Bilibili CDN avoids 403; each redirect rebuilds headers and pins a newly validated address', async () => {
  for (const domain of ['bilivideo.com', 'bilivideo.cn', 'hdslb.com', 'akamaized.net', 'bilibili.com', 'b23.tv']) {
    assert.ok(isBilibiliMediaHost(domain) && isBilibiliMediaHost(`a.b.${domain}`));
    assert.ok(!isBilibiliMediaHost(`not${domain}`) && !isBilibiliMediaHost(`${domain}.example.org`));
  }
  const hosts = ['a.bilivideo.com', 'bilivideo.com.example.org', 'b.hdslb.com'];
  const seen = [];
  const opened = await openValidatedPublicStream(`https://${hosts[0]}/song`, {
    lookupImpl: async (host) => [{ address: `93.184.216.${hosts.indexOf(host) + 1}` }],
    httpsImpl: { get({ hostname, headers, lookup }, cb) {
      const i = seen.length;
      seen.push({ hostname, headers });
      lookup(hostname, {}, (_, ip) => { seen[i].ip = ip; });
      const statusCode = i !== 1 && !headers.Referer ? 403 : i === 2 ? 200 : 302;
      queueMicrotask(() => cb(Object.assign(new PassThrough(), { statusCode, headers: {
        location: `https://${hosts[i + 1]}/song`, 'set-cookie': 'private',
      } })));
      return new EventEmitter();
    } },
  });
  assert.equal(opened.statusCode, 200);
  opened.stream.destroy();
  assert.deepEqual(seen.map((r) => r.hostname), hosts);
  assert.deepEqual(seen.map((r) => r.ip), ['93.184.216.1', '93.184.216.2', '93.184.216.3']);
  for (const { headers } of [seen[0], seen[2]]) {
    assert.match(headers['User-Agent'], /^Mozilla\//);
    assert.equal(headers.Referer, 'https://www.bilibili.com/');
    assert.equal(headers.Origin, 'https://www.bilibili.com');
    assert.equal(headers.Accept, '*/*');
  }
  assert.deepEqual(Object.keys(seen[1].headers), ['User-Agent']);
  assert.doesNotMatch(JSON.stringify(seen), /cookie|authorization/i);
});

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
    prefsFile: null,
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
