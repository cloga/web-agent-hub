import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIP_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-hub-host-token',
]);

function makeAbortError(reason) {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function normalizeHeaders(input) {
  const out = {};
  if (!input) return out;
  if (typeof input.forEach === 'function') {
    input.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value);
    });
    return out;
  }
  const entries = Array.isArray(input) ? input : Object.entries(input);
  for (const [key, value] of entries) {
    if (value === undefined || value === null) continue;
    out[String(key).toLowerCase()] = String(value);
  }
  return out;
}

function normalizeBody(body, headers) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) {
    if (!headers['content-type']) {
      headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
    }
    return Buffer.from(body.toString(), 'utf8');
  }
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  return Buffer.from(String(body), 'utf8');
}

function decodeResponseBody(buffer, contentEncoding) {
  const enc = String(contentEncoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity' || buffer.length === 0) return buffer;
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buffer);
    if (enc === 'deflate') return zlib.inflateSync(buffer);
    if (enc === 'br') return zlib.brotliDecompressSync(buffer);
  } catch {
    return buffer;
  }
  return buffer;
}

function buildResponseHeaders(rawHeaders) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders || {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, String(item));
    } else {
      headers.set(key, String(value));
    }
  }
  return headers;
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function makeResponse({ status, statusText, url, redirected, headers, buffer }) {
  const body = NULL_BODY_STATUSES.has(status)
    ? null
    : new ReadableStream({
        start(controller) {
          if (buffer.length > 0) {
            controller.enqueue(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
          }
          controller.close();
        },
      });
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: statusText || '',
    url,
    redirected: Boolean(redirected),
    headers,
    body,
    async arrayBuffer() {
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    },
    async bytes() {
      return new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
    },
    async text() {
      return buffer.toString('utf8');
    },
    async json() {
      return JSON.parse(buffer.toString('utf8'));
    },
  };
}

function isNoProxyHost(parsedUrl, noProxyRaw) {
  const raw = String(noProxyRaw || '').trim();
  if (!raw) return false;
  const targetHost = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const targetPort = parsedUrl.port || (parsedUrl.protocol === 'https:' ? '443' : '80');
  for (const part of raw.split(',')) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let patternHost = entry;
    let patternPort = '';
    if (entry.startsWith('[')) {
      const closeIdx = entry.indexOf(']');
      if (closeIdx > 0) {
        patternHost = entry.slice(1, closeIdx);
        if (entry[closeIdx + 1] === ':') patternPort = entry.slice(closeIdx + 2);
      }
    } else {
      const colonIdx = entry.lastIndexOf(':');
      if (colonIdx > 0 && entry.indexOf(':') === colonIdx) {
        patternHost = entry.slice(0, colonIdx);
        patternPort = entry.slice(colonIdx + 1);
      }
    }
    if (patternPort && patternPort !== targetPort) continue;
    const suffix = patternHost.startsWith('.') ? patternHost.slice(1) : patternHost;
    if (!suffix) continue;
    if (targetHost === suffix || targetHost.endsWith(`.${suffix}`)) return true;
  }
  return false;
}

export function resolveProxyUrl(parsedUrl, env = process.env) {
  if (!env || typeof env !== 'object') return null;
  if (isNoProxyHost(parsedUrl, env.NO_PROXY || env.no_proxy)) return null;
  const raw = parsedUrl.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '');
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

function buildProxyAuthHeader(proxyUrl) {
  if (!proxyUrl || (!proxyUrl.username && !proxyUrl.password)) return '';
  const user = decodeURIComponent(proxyUrl.username || '');
  const pass = decodeURIComponent(proxyUrl.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function openConnectTunnel(proxyUrl, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError(signal.reason));
      return;
    }
    let settled = false;
    let connectReq = null;
    const finish = (err, socket) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      if (err) reject(err);
      else resolve(socket);
    };
    const onAbort = () => {
      const abortErr = makeAbortError(signal?.reason);
      try { connectReq?.destroy(abortErr); } catch {}
      finish(abortErr);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const proxyIsHttps = proxyUrl.protocol === 'https:';
    const transport = proxyIsHttps ? https : http;
    const authority = targetHost.includes(':') ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
    const headers = { host: authority };
    const proxyAuth = buildProxyAuthHeader(proxyUrl);
    if (proxyAuth) headers['proxy-authorization'] = proxyAuth;

    connectReq = transport.request({
      protocol: proxyUrl.protocol,
      hostname: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
      port: proxyUrl.port || (proxyIsHttps ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers,
      agent: false,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 500,
    });
    connectReq.on('connect', (res, socket, head) => {
      if (settled) {
        try { socket.destroy(); } catch {}
        return;
      }
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch {}
        finish(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      finish(null, socket);
    });
    connectReq.on('error', (err) => finish(err));
    connectReq.end();
  });
}

/**
 * Create a Fetch-compatible HTTP/1.1 client backed by Node's native `node:http` and `node:https`.
 *
 * Avoids Node v26+ bundled undici's default HTTP/2 negotiation, which can hit
 * nodejs/undici#6187 (unbounded native 9-byte empty DATA frame loop on aborted POST bodies).
 */
export function createHttp1Fetch({
  httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 500 }),
  httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 500 }),
  maxRedirects = 5,
  env = process.env,
} = {}) {
  async function requestOnce(parsedUrl, { method, headers, bodyBuffer, signal }) {
    if (signal?.aborted) {
      throw makeAbortError(signal.reason);
    }

    const isHttps = parsedUrl.protocol === 'https:';
    if (!isHttps && parsedUrl.protocol !== 'http:') {
      throw new TypeError(`Unsupported protocol for http1Fetch: ${parsedUrl.protocol}`);
    }

    const reqHeaders = { ...headers };
    if (bodyBuffer !== null && !reqHeaders['content-length'] && !reqHeaders['transfer-encoding']) {
      reqHeaders['content-length'] = String(bodyBuffer.length);
    }

    const targetHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    const targetPort = Number(parsedUrl.port) || (isHttps ? 443 : 80);
    const proxyUrl = resolveProxyUrl(parsedUrl, env);

    let tunnelSocket = null;
    let transport = isHttps ? https : http;
    let reqOptions;

    if (proxyUrl && isHttps) {
      const rawSocket = await openConnectTunnel(proxyUrl, targetHost, targetPort, signal);
      if (signal?.aborted) {
        try { rawSocket.destroy(); } catch {}
        throw makeAbortError(signal.reason);
      }
      try {
        tunnelSocket = tls.connect({
          socket: rawSocket,
          host: targetHost,
          ...(!net.isIP(targetHost) ? { servername: targetHost } : {}),
          ...(httpsAgent?.options?.ca ? { ca: httpsAgent.options.ca } : {}),
          ...(httpsAgent?.options?.rejectUnauthorized !== undefined
            ? { rejectUnauthorized: httpsAgent.options.rejectUnauthorized } : {}),
          ALPNProtocols: ['http/1.1'],
        });
      } catch (err) {
        try { rawSocket.destroy(err); } catch {}
        throw err;
      }
      const tunnelAgent = new https.Agent({ keepAlive: false });
      tunnelAgent.createConnection = () => tunnelSocket;
      reqOptions = {
        protocol: 'https:',
        hostname: targetHost,
        port: targetPort,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers: reqHeaders,
        agent: tunnelAgent,
      };
    } else if (proxyUrl && !isHttps) {
      const proxyIsHttps = proxyUrl.protocol === 'https:';
      transport = proxyIsHttps ? https : http;
      const proxyAuth = buildProxyAuthHeader(proxyUrl);
      if (proxyAuth && !reqHeaders['proxy-authorization']) {
        reqHeaders['proxy-authorization'] = proxyAuth;
      }
      if (!reqHeaders.host) {
        reqHeaders.host = parsedUrl.host;
      }
      reqOptions = {
        protocol: proxyUrl.protocol,
        hostname: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
        port: Number(proxyUrl.port) || (proxyIsHttps ? 443 : 80),
        path: parsedUrl.href,
        method,
        headers: reqHeaders,
        agent: false,
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 500,
      };
    } else {
      reqOptions = {
        protocol: parsedUrl.protocol,
        hostname: targetHost,
        port: targetPort,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers: reqHeaders,
        agent: isHttps ? httpsAgent : httpAgent,
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 500,
      };
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let req = null;

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        if (err && tunnelSocket && !tunnelSocket.destroyed) {
          try { tunnelSocket.destroy(err); } catch {}
        }
        if (err) reject(err);
        else resolve(value);
      };

      const onAbort = () => {
        const abortErr = makeAbortError(signal?.reason);
        try { req?.destroy(abortErr); } catch {}
        try { tunnelSocket?.destroy(abortErr); } catch {}
        finish(abortErr);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req = transport.request(
        reqOptions,
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on('end', () => {
            const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
            const decoded = decodeResponseBody(raw, res.headers['content-encoding']);
            finish(null, {
              status: Number(res.statusCode) || 0,
              statusText: res.statusMessage || '',
              rawHeaders: res.headers || {},
              buffer: decoded,
            });
          });
          res.on('error', (err) => finish(err));
          res.on('close', () => {
            if (!res.complete) {
              finish(new Error('Response stream closed prematurely'));
            }
          });
        },
      );

      req.on('error', (err) => finish(err));

      if (bodyBuffer !== null && bodyBuffer.length > 0) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  }

  return async function http1Fetch(input, init = {}) {
    const redirectMode = init.redirect || 'follow';
    const signal = init.signal || null;
    let currentUrl = input instanceof URL ? new URL(input.href) : new URL(String(input));
    let method = String(init.method || 'GET').toUpperCase();
    let headers = normalizeHeaders(init.headers);
    let bodyBuffer = normalizeBody(init.body, headers);
    let redirected = false;

    for (let hops = 0; hops <= maxRedirects; hops += 1) {
      const res = await requestOnce(currentUrl, { method, headers, bodyBuffer, signal });
      const location = res.rawHeaders.location;

      if (REDIRECT_STATUSES.has(res.status) && location) {
        if (redirectMode === 'error') {
          throw new TypeError(`Unexpected redirect (HTTP ${res.status}) for ${currentUrl.href}`);
        }
        if (redirectMode === 'follow') {
          if (hops >= maxRedirects) {
            throw new TypeError(`Redirect count exceeded (${maxRedirects}) for ${currentUrl.href}`);
          }
          const nextUrl = new URL(location, currentUrl);
          const nextHeaders = { ...headers };
          if (nextUrl.origin !== currentUrl.origin) {
            for (const key of CROSS_ORIGIN_STRIP_HEADERS) {
              delete nextHeaders[key];
            }
          }
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
            method = 'GET';
            bodyBuffer = null;
            delete nextHeaders['content-length'];
            delete nextHeaders['content-type'];
          }
          currentUrl = nextUrl;
          headers = nextHeaders;
          redirected = true;
          continue;
        }
      }

      return makeResponse({
        status: res.status,
        statusText: res.statusText,
        url: currentUrl.href,
        redirected,
        headers: buildResponseHeaders(res.rawHeaders),
        buffer: res.buffer,
      });
    }

    throw new TypeError(`Redirect count exceeded (${maxRedirects})`);
  };
}

export const http1Fetch = createHttp1Fetch();

export async function fetchWithRetry(fetchImpl, url, { retries = 3, timeoutMs = 20000, headers = {} } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, {
        ...(controller ? { signal: controller.signal } : {}),
        headers: { 'Cache-Control': 'no-cache', ...headers },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${url}`);
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}
