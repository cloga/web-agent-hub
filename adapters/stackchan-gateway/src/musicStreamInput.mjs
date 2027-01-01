import net from 'node:net';

export const BILIBILI_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function isBilibiliMediaHost(hostname) {
  return /(?:^|\.)(?:bilibili\.com|b23\.tv|bilivideo\.com|bilivideo\.cn|hdslb\.com|akamaized\.net)$/i.test(hostname);
}

function parseContentLength(value) {
  const length = /^\d+$/.test(String(value)) ? Number(value) : 0;
  return Number.isSafeInteger(length) && length > 0 ? length : null;
}

export function requestMusicStream({ url, hostname, addresses: [address] }, { httpImpl, httpsImpl, signal, timeoutMs, streamIdleTimeoutMs }) {
  const parsed = new URL(url);
  const family = net.isIP(address) || 4;
  const client = parsed.protocol === 'https:' ? httpsImpl : httpImpl;
  const options = {
    hostname,
    port: parsed.port || undefined,
    path: `${parsed.pathname}${parsed.search}`,
    method: 'GET',
    // Build from scratch for each validated hop, never from extractor or redirect headers.
    headers: isBilibiliMediaHost(hostname) ? {
      'User-Agent': BILIBILI_USER_AGENT,
      Referer: 'https://www.bilibili.com/',
      Origin: 'https://www.bilibili.com',
      Accept: '*/*',
    } : { 'User-Agent': 'web-agent-hub-music-player/1.0' },
    lookup(_host, opts, cb) {
      const callback = typeof opts === 'function' ? opts : cb;
      if (opts?.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    },
    ...(parsed.protocol === 'https:' && net.isIP(hostname) === 0 ? { servername: hostname } : {}),
    ...(signal ? { signal } : {}),
  };
  return new Promise((resolve) => {
    let req, response, headerTimer;
    const fail = (error) => {
      clearTimeout(headerTimer);
      if (response) {
        // Preserve a socket error before HTTP replaces it with a generic "aborted".
        if (!response.complete) response.destroy(error);
      } else {
        resolve({ ok: false, error: `Upstream request failed: ${error.message}` });
      }
    };
    try {
      req = client.get(options, (res) => {
        clearTimeout(headerTimer);
        response = res;
        req.setTimeout?.(0);
        // The caller takes ownership after this callback has returned.
        res.on('error', () => {});
        if (streamIdleTimeoutMs > 0 && typeof res.setTimeout === 'function') {
          res.setTimeout(streamIdleTimeoutMs, () => {
            if (!res.complete) res.destroy(new Error('Upstream stream idle timeout'));
          });
          // Direct piping and the bounded queue's overflow path can pause reads.
          const setReadTimeout = (ms) => { if (!res.complete && !res.destroyed) res.setTimeout(ms); };
          res.on('pause', () => setReadTimeout(0));
          res.on('resume', () => setReadTimeout(streamIdleTimeoutMs));
        }
        resolve({ ok: true, stream: res, req, contentLength: parseContentLength(res.headers?.['content-length']) });
      });
    } catch (error) {
      fail(error);
      return;
    }
    req.on('error', fail);
    if (timeoutMs > 0) {
      headerTimer = setTimeout(() => {
        const error = new Error('Upstream request timeout');
        fail(error);
        req.destroy(error);
      }, timeoutMs);
      headerTimer.unref();
    }
  });
}

export function feedMusicStream({ stream, contentLength }, stdin, { signal, maxBufferedTrackBytes }) {
  let buffered = contentLength > 0 && contentLength <= maxBufferedTrackBytes;
  let bytesReceived = 0, head = 0;
  let blocked = false, ended = false, aborted = false, disposed = false, error = null;
  const queue = [];

  function dispose() {
    if (disposed) return;
    disposed = true;
    queue.length = 0;
    stream.unpipe(stdin);
    stream.off('data', countBytes);
    stream.off('data', onBufferedData);
    stream.off('end', onEnd);
    stream.off('aborted', onAborted);
    stream.off('error', onError);
    stream.off('close', onClose);
    stdin.off('drain', onDrain);
    stdin.off('close', dispose);
    signal.removeEventListener('abort', dispose);
    if (!stream.readableEnded) stream.destroy();
  }

  function fail(cause) {
    if (disposed || signal.aborted) return;
    const short = contentLength > 0 && bytesReceived < contentLength;
    const incomplete = short || aborted || stream.aborted || stream.complete === false || !ended;
    const detail = short ? `Upstream stream truncated (${bytesReceived}/${contentLength} bytes)`
      : incomplete ? 'Upstream stream closed before completion' : '';
    const reason = cause?.message;
    error = new Error([detail, reason === 'aborted' ? '' : reason].filter(Boolean).join('; ') || 'Upstream stream aborted');
    dispose();
    if (!stdin.destroyed && !stdin.writableEnded) stdin.end();
  }

  function write(chunk) {
    blocked = !stdin.write(chunk);
  }

  function countBytes(chunk) { bytesReceived += chunk.length; }

  function pipeDirect() {
    stdin.off('drain', onDrain);
    stream.off('data', onBufferedData);
    stream.on('data', countBytes);
    stream.pipe(stdin, { end: false });
  }

  function onBufferedData(chunk) {
    if (bytesReceived + chunk.length > maxBufferedTrackBytes) {
      // Put the overflow chunk back in the Readable; drain the bounded queue first.
      buffered = false;
      stream.pause();
      stream.unshift(chunk);
      if (!blocked) pipeDirect();
      return;
    }
    countBytes(chunk);
    if (blocked) queue.push(chunk);
    else write(chunk);
  }

  function onDrain() {
    blocked = false;
    while (!blocked && head < queue.length) {
      const chunk = queue[head];
      queue[head++] = undefined;
      write(chunk);
    }
    if (head === queue.length) {
      queue.length = 0;
      head = 0;
    }
    if (!blocked) {
      if (ended) stdin.end();
      else if (!buffered) pipeDirect();
    }
  }

  function onAborted() { aborted = true; }
  function onError(cause) { fail(cause); }
  function onClose() { if (!ended) fail(stream.errored); }
  function onEnd() {
    ended = true;
    if ((contentLength > 0 && bytesReceived < contentLength) || aborted || stream.aborted || stream.complete === false) fail();
    else if (!blocked) stdin.end();
  }

  stream.once('end', onEnd);
  stream.once('aborted', onAborted);
  stream.once('error', onError);
  stream.once('close', onClose);
  stdin.on('drain', onDrain);
  stdin.once('close', dispose);
  signal.addEventListener('abort', dispose, { once: true });
  if (stream.destroyed && !stream.readableEnded) onClose();
  else if (stdin.destroyed || signal.aborted) dispose();
  else if (buffered) stream.on('data', onBufferedData);
  else pipeDirect();
  return { dispose, get error() { return error; }, get bytesReceived() { return bytesReceived; } };
}
