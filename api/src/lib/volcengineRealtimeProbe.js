'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const DEFAULT_VALIDATION_TIMEOUT_MS = 10_000;
const MAX_HTTP_ERROR_BODY_BYTES = 512;
const MAX_WS_BUFFER_BYTES = 256 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime';
const DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL = 'seed-asr-realtime-2.0';
const DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';

const VOLCENGINE_ALLOWED_EXACT_HOSTS = new Set(['openspeech.bytedance.com']);
const VOLCENGINE_ALLOWED_HOST_SUFFIXES = Object.freeze(['.bytedance.com', '.volces.com', '.volcengine.com']);
const DNS_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isAllowedVolcengineHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || net.isIP(h) !== 0 || isLoopbackHost(h)) return false;
  if (!DNS_HOSTNAME_RE.test(h)) return false;
  if (VOLCENGINE_ALLOWED_EXACT_HOSTS.has(h)) return true;
  return VOLCENGINE_ALLOWED_HOST_SUFFIXES.some((suffix) => h.endsWith(suffix) && h.length > suffix.length);
}

function parseVolcengineRealtimeUrl(
  raw,
  fallback = DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
  { allowLoopbackWs = false } = {},
) {
  const value = String(raw || '').trim();
  if (!value) return fallback;
  try {
    const u = new URL(value);
    if (!u.hostname || u.username || u.password) return '';
    if (u.protocol === 'wss:' && isAllowedVolcengineHostname(u.hostname)) return u.toString();
    if (allowLoopbackWs === true && u.protocol === 'ws:' && isLoopbackHost(u.hostname)) return u.toString();
    return '';
  } catch {
    return '';
  }
}

function parseVolcengineHttpsUrl(
  raw,
  fallback = DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT,
  { allowLoopbackHttp = false } = {},
) {
  const value = String(raw || '').trim();
  if (!value) return fallback;
  try {
    const u = new URL(value);
    if (!u.hostname || u.username || u.password) return '';
    if (u.protocol === 'https:' && isAllowedVolcengineHostname(u.hostname)) return u.toString();
    if (allowLoopbackHttp === true && u.protocol === 'http:' && isLoopbackHost(u.hostname)) return u.toString();
    return '';
  } catch {
    return '';
  }
}

function sanitizeSnippet(raw, secrets = [], maxLen = 200) {
  let text = String(raw || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    const s = String(secret || '').trim();
    if (s.length >= 4 && text.includes(s)) {
      text = text.split(s).join('[REDACTED]');
    }
  }
  return text.slice(0, maxLen);
}

function extractNetworkError(err, timeoutMs) {
  if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.cause?.name === 'AbortError')) {
    return { code: 'AbortError', detail: `请求超时（${timeoutMs}ms）` };
  }
  const code = String(err?.cause?.code || err?.code || err?.name || 'NETWORK_ERROR').trim() || 'NETWORK_ERROR';
  const detail = sanitizeSnippet(err?.cause?.message || err?.message || code, [], 180) || code;
  return { code, detail };
}

function parseFirstJsonObject(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === 'object') return obj;
  } catch { /* try line-by-line SSE/NDJSON */ }
  for (const line of trimmed.split(/\r?\n/)) {
    const part = line.trim();
    if (!part) continue;
    const jsonText = part.startsWith('data:') ? part.slice(5).trim() : part;
    if (!jsonText) continue;
    try {
      const obj = JSON.parse(jsonText);
      if (obj && typeof obj === 'object') return obj;
    } catch { /* continue */ }
  }
  return null;
}

function extractJsonErrorFields(rawText, secrets = []) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return { upstreamCode: '', detail: '' };
  const obj = parseFirstJsonObject(trimmed);
  if (obj) {
    const upstreamCode = String(obj.header?.code ?? obj.error?.code ?? obj.code ?? '').trim();
    const rawMsg = obj.header?.message
      ?? obj.error?.message
      ?? obj.Message
      ?? obj.message
      ?? obj.error_description
      ?? '';
    const detail = sanitizeSnippet(rawMsg, secrets, 200);
    if (upstreamCode || detail) return { upstreamCode, detail };
  }
  return { upstreamCode: '', detail: sanitizeSnippet(trimmed, secrets, 200) };
}

function encodeWsClientFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function probeVolcengineRealtimeWs({
  apiKey,
  endpoint = DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
  model = DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL,
  timeoutMs = DEFAULT_VALIDATION_TIMEOUT_MS,
  allowLoopbackWs = false,
} = {}) {
  const cleanEndpoint = parseVolcengineRealtimeUrl(
    endpoint,
    DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
    { allowLoopbackWs },
  );
  if (!cleanEndpoint) {
    return Promise.resolve({
      ok: false,
      code: 'INVALID_ENDPOINT',
      status: 0,
      model,
      message: '豆包实时 ASR 地址无效（仅允许火山引擎 wss:// 域名）',
    });
  }

  const u = new URL(cleanEndpoint);
  const isSecure = u.protocol === 'wss:';
  const transport = isSecure ? https : http;
  const port = u.port ? Number(u.port) : (isSecure ? 443 : 80);
  const path = `${u.pathname || '/'}${u.search || ''}`;
  const wsKey = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_VALIDATION_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    let activeSocket = null;
    let req = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (req && !req.destroyed) {
        try { req.destroy(); } catch { /* ignore */ }
      }
      if (activeSocket && !activeSocket.destroyed) {
        try { activeSocket.destroy(); } catch { /* ignore */ }
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        code: 'ETIMEDOUT',
        status: 0,
        model,
        message: `豆包实时 ASR 握手超时（${ms}ms）`,
      });
    }, ms);

    try {
      req = transport.request({
        hostname: u.hostname,
        port,
        path,
        method: 'GET',
        headers: {
          Host: u.host,
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': wsKey,
          'X-Api-Key': apiKey,
          'User-Agent': 'web-agent-hub-capability-validator',
        },
      });

    req.on('error', (err) => {
      const { code, detail } = extractNetworkError(err, ms);
      finish({
        ok: false,
        code,
        status: 0,
        model,
        message: `豆包实时 ASR 网络失败（${code}）：${detail}`,
      });
    });

    req.on('response', (res) => {
      const statusCode = Number(res.statusCode || 0);
      const chunks = [];
      let collected = 0;
      const doneBody = () => {
        try { res.destroy?.(); } catch { /* ignore */ }
        const rawText = Buffer.concat(chunks).toString('utf8');
        const { detail } = extractJsonErrorFields(rawText, [apiKey]);
        const prefix = statusCode === 401 || statusCode === 403
          ? `豆包实时 ASR 鉴权失败（HTTP ${statusCode}）`
          : `豆包实时 ASR 握手被拒绝（HTTP ${statusCode}）`;
        finish({
          ok: false,
          code: `HTTP_${statusCode}`,
          status: statusCode,
          model,
          message: detail ? `${prefix}：${detail}` : prefix,
        });
      };
      res.on('data', (chunk) => {
        if (collected >= MAX_HTTP_ERROR_BODY_BYTES) return;
        const remain = MAX_HTTP_ERROR_BODY_BYTES - collected;
        const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
        chunks.push(slice);
        collected += slice.length;
        if (collected >= MAX_HTTP_ERROR_BODY_BYTES) doneBody();
      });
      res.on('end', doneBody);
      res.on('close', doneBody);
      res.on('error', doneBody);
    });

    req.on('upgrade', (res, socket, head) => {
      activeSocket = socket;
      const acceptHeader = String(res.headers['sec-websocket-accept'] || '').trim();
      if (acceptHeader !== expectedAccept) {
        finish({
          ok: false,
          code: 'INVALID_WS_ACCEPT',
          status: 101,
          model,
          message: '豆包实时 ASR WebSocket 握手校验失败（缺少或不匹配的 Sec-WebSocket-Accept）',
        });
        return;
      }

      let buf = Buffer.alloc(0);
      let fragmentOpcode = 0;
      let fragmentChunks = [];
      let fragmentBytes = 0;

      const sendCloseAndFinish = (result) => {
        try {
          if (!socket.destroyed) {
            socket.write(encodeWsClientFrame(0x8, Buffer.from([0x03, 0xe8])));
          }
        } catch { /* ignore */ }
        finish(result);
      };

      const handleTextMessage = (text) => {
        let msg;
        try { msg = JSON.parse(text); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'session.created') {
          sendCloseAndFinish({
            ok: true,
            code: 'OK',
            status: 101,
            model,
            message: `豆包实时 ASR（${model}）握手通过`,
          });
          return;
        }
        if (msg.type === 'session.failed' || msg.type === 'error') {
          const code = String(msg.error?.code || msg.code || 'SESSION_FAILED').trim() || 'SESSION_FAILED';
          const detail = sanitizeSnippet(msg.error?.message || msg.message || msg.error?.type || code, [apiKey], 200) || code;
          sendCloseAndFinish({
            ok: false,
            code,
            status: 101,
            model,
            message: `豆包实时 ASR 拒绝会话（${code}）：${detail}`,
          });
        }
      };

      const processBuffer = () => {
        while (!settled && buf.length >= 2) {
          const b0 = buf[0];
          const b1 = buf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (buf.length < 4) break;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buf.length < 10) break;
            const bigLen = buf.readBigUInt64BE(2);
            if (bigLen > BigInt(MAX_WS_BUFFER_BYTES)) {
              finish({ ok: false, code: 'WS_FRAME_TOO_LARGE', status: 101, model, message: '豆包实时 ASR 返回帧过大' });
              return;
            }
            payloadLen = Number(bigLen);
            offset = 10;
          }

          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + payloadLen) break;

          let payload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
          if (masked) {
            const maskKey = buf.subarray(offset, offset + 4);
            const unmasked = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
            payload = unmasked;
          }
          buf = buf.subarray(offset + maskLen + payloadLen);

          if (opcode === 0x9) {
            try { socket.write(encodeWsClientFrame(0x0a, payload)); } catch { /* ignore */ }
            continue;
          }
          if (opcode === 0x0a) continue;
          if (opcode === 0x8) {
            const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            const reason = payload.length > 2 ? sanitizeSnippet(payload.subarray(2).toString('utf8'), [apiKey], 160) : '';
            finish({
              ok: false,
              code: `WS_CLOSE_${closeCode}`,
              status: 101,
              model,
              message: `豆包实时 ASR 连接关闭（${closeCode}）${reason ? `：${reason}` : ''}`,
            });
            return;
          }
          if (opcode === 0x1) {
            if (fin) {
              fragmentOpcode = 0;
              fragmentChunks = [];
              fragmentBytes = 0;
              handleTextMessage(payload.toString('utf8'));
            } else {
              if (payload.length > MAX_WS_BUFFER_BYTES) {
                finish({ ok: false, code: 'WS_BUFFER_OVERFLOW', status: 101, model, message: '豆包实时 ASR 分片响应超出缓冲区限制' });
                return;
              }
              fragmentOpcode = 0x1;
              fragmentChunks = [Buffer.from(payload)];
              fragmentBytes = payload.length;
            }
          } else if (opcode === 0x0 && fragmentOpcode === 0x1) {
            fragmentBytes += payload.length;
            if (fragmentBytes > MAX_WS_BUFFER_BYTES) {
              fragmentOpcode = 0;
              fragmentChunks = [];
              fragmentBytes = 0;
              finish({ ok: false, code: 'WS_BUFFER_OVERFLOW', status: 101, model, message: '豆包实时 ASR 分片响应超出缓冲区限制' });
              return;
            }
            fragmentChunks.push(Buffer.from(payload));
            if (fin) {
              const fullText = Buffer.concat(fragmentChunks, fragmentBytes).toString('utf8');
              fragmentOpcode = 0;
              fragmentChunks = [];
              fragmentBytes = 0;
              handleTextMessage(fullText);
            }
          }
        }
      };

      const onData = (chunk) => {
        if (settled || !chunk || chunk.length === 0) return;
        if (buf.length + chunk.length > MAX_WS_BUFFER_BYTES) {
          finish({ ok: false, code: 'WS_BUFFER_OVERFLOW', status: 101, model, message: '豆包实时 ASR 响应超出缓冲区限制' });
          return;
        }
        buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
        processBuffer();
      };

      socket.on('data', onData);
      socket.on('error', (err) => {
        const { code, detail } = extractNetworkError(err, ms);
        finish({ ok: false, code, status: 101, model, message: `豆包实时 ASR 连接异常（${code}）：${detail}` });
      });
      socket.on('close', () => {
        finish({ ok: false, code: 'WS_CLOSED', status: 101, model, message: '豆包实时 ASR 连接在会话确认前关闭' });
      });

      const createPayload = {
        type: 'session.create',
        event_id: `probe_${crypto.randomUUID()}`,
        session: {
          type: 'transcription',
          audio: {
            input: {
              format: { type: 'pcm', rate: 16000 },
              transcription: { model, delay: 'medium' },
              turn_detection: null,
            },
          },
        },
        extension: { request: { recognition_scenario: 'voice_assistant' } },
      };

      try {
        socket.write(encodeWsClientFrame(0x1, Buffer.from(JSON.stringify(createPayload), 'utf8')));
      } catch (err) {
        const { code, detail } = extractNetworkError(err, ms);
        finish({ ok: false, code, status: 101, model, message: `豆包实时 ASR 发送握手失败（${code}）：${detail}` });
        return;
      }

      if (head && head.length > 0) onData(head);
    });

      req.end();
    } catch (err) {
      const { code, detail } = extractNetworkError(err, ms);
      finish({
        ok: false,
        code,
        status: 0,
        model,
        message: `豆包实时 ASR 请求参数无效（${code}）：${detail}`,
      });
    }
  });
}

module.exports = {
  DEFAULT_VALIDATION_TIMEOUT_MS,
  MAX_WS_BUFFER_BYTES,
  DEFAULT_VOLCENGINE_REALTIME_ASR_ENDPOINT,
  DEFAULT_VOLCENGINE_REALTIME_ASR_MODEL,
  DEFAULT_VOLCENGINE_TTS_V3_ENDPOINT,
  isLoopbackHost,
  isAllowedVolcengineHostname,
  parseVolcengineRealtimeUrl,
  parseVolcengineHttpsUrl,
  sanitizeSnippet,
  extractNetworkError,
  extractJsonErrorFields,
  probeVolcengineRealtimeWs,
};
