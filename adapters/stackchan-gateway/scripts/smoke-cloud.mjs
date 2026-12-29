#!/usr/bin/env node
/**
 * Post-deploy Cloud Smoke Test for StackChan Gateway.
 *
 * Connects an isolated synthetic deviceId over /ws (protocol v1) in per-device
 * `echo` or `stt_only` mode without mutating the gateway's global pipelineMode,
 * streams an Opus utterance + trailing silence, verifies STT/TTS round-trip and
 * /health diagnostics, and confirms clean removal on disconnect.
 *
 * Tokens are read strictly from environment variables (never CLI flags) and are
 * never printed to stdout, stderr, or error messages:
 *   - STACKCHAN_DEVICE_TOKEN
 *   - STACKCHAN_CONTROL_TOKEN
 *   - STACKCHAN_OTA_TOKEN (optional; enables /xiaozhi/ota/ check)
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

import {
  extractOpusPacketsFromOgg,
  transcodeAudioToOpusPackets,
} from '../src/audioCodec.mjs';
import { wrapPcm16AsWav } from '../src/speech.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

const VALID_SMOKE_MODES = new Set(['echo', 'stt_only']);
const VALID_GLOBAL_MODES = new Set(['agent', 'echo', 'stt_only']);
const OPUS_SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, Math.max(0, ms));
  timer.unref?.();
});

export function redactSecrets(input, secrets = []) {
  let out = String(input ?? '');
  for (const secret of secrets) {
    const s = String(secret || '').trim();
    if (s.length >= 4) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

function makeSpeechBandPcm16(durationMs = 1200, sampleRate = 16000) {
  const sampleCount = Math.max(960, Math.round((durationMs / 1000) * sampleRate));
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const t = i / sampleRate;
    const envelope = Math.min(1, t * 12) * Math.min(1, ((sampleCount - i) / sampleRate) * 12);
    const wave = 0.65 * Math.sin(2 * Math.PI * 360 * t) + 0.35 * Math.sin(2 * Math.PI * 720 * t);
    const sample = Math.round(7000 * envelope * wave);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i * 2);
  }
  return buf;
}

function makeFallbackSpeechOpusFrames(count = 20) {
  const frames = [];
  for (let i = 0; i < count; i += 1) {
    const frame = Buffer.alloc(48);
    frame[0] = 0x78; // RFC 6716 SILK-only WB 60ms mono TOC
    for (let j = 1; j < frame.length; j += 1) {
      frame[j] = ((i * 31 + j * 17) & 0xfe) | 0x01;
    }
    frames.push(frame);
  }
  return frames;
}

export async function buildSmokeOpusUtterance({
  audioPath = '',
  speechFrames = 20,
  silenceFrames = 20,
  sampleRate = 16000,
  frameDurationMs = 60,
  ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
} = {}) {
  let speechPackets = [];
  let audioSource = 'ffmpeg_tone';

  if (audioPath) {
    const raw = fs.readFileSync(audioPath);
    if (raw.length >= 4 && raw[0] === 0x4f && raw[1] === 0x67 && raw[2] === 0x67 && raw[3] === 0x53) {
      speechPackets = extractOpusPacketsFromOgg(raw);
      audioSource = 'ogg_fixture';
    } else {
      speechPackets = await transcodeAudioToOpusPackets(raw, {
        sampleRate,
        channels: 1,
        frameDurationMs,
        ffmpegBin,
      });
      audioSource = 'audio_file_ffmpeg';
    }
    if (speechPackets.length === 0) {
      throw new Error(`Audio file produced zero Opus packets: ${audioPath}`);
    }
  } else {
    const durationMs = Math.max(300, Math.round(speechFrames * frameDurationMs));
    const wav = wrapPcm16AsWav(makeSpeechBandPcm16(durationMs, sampleRate), {
      sampleRate,
      channels: 1,
      bitsPerSample: 16,
    });
    try {
      speechPackets = await transcodeAudioToOpusPackets(wav, {
        sampleRate,
        channels: 1,
        frameDurationMs,
        ffmpegBin,
      });
      audioSource = 'ffmpeg_tone';
    } catch {
      speechPackets = makeFallbackSpeechOpusFrames(Math.max(5, speechFrames));
      audioSource = 'synthetic_fallback';
    }
  }

  const trailingSilence = Array.from({ length: Math.max(1, silenceFrames) }, () => Buffer.from(OPUS_SILENCE_FRAME));
  return {
    speechPackets,
    silencePackets: trailingSilence,
    audioSource,
  };
}

function connectRawWebSocket({ wsUrl, bearerToken = '', headers = {}, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const isSecure = parsed.protocol === 'wss:';
    const port = parsed.port ? Number(parsed.port) : (isSecure ? 443 : 80);
    const hostHeader = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    const reqPath = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const wsKey = crypto.randomBytes(16).toString('base64');

    const socket = isSecure
      ? tls.connect({ host: parsed.hostname, port, servername: parsed.hostname })
      : net.connect({ host: parsed.hostname, port });

    const emitter = new EventEmitter();
    const jsonMessages = [];
    const binaryMessages = [];
    let upgraded = false;
    let settled = false;
    let closed = false;
    let recvBuf = Buffer.alloc(0);
    let fragOpcode = null;
    let fragChunks = [];

    const connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`WebSocket upgrade timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    connectTimer.unref?.();

    const failConnect = (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        socket.destroy();
        reject(err);
      }
    };

    const parseFrames = () => {
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0];
        const b1 = recvBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          payloadLen = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + payloadLen) return;

        let payload;
        if (masked) {
          const maskKey = recvBuf.subarray(offset, offset + 4);
          const raw = recvBuf.subarray(offset + 4, offset + 4 + payloadLen);
          payload = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) payload[i] = raw[i] ^ maskKey[i & 3];
        } else {
          payload = Buffer.from(recvBuf.subarray(offset, offset + payloadLen));
        }
        recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x9) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeWsFrame(0x0a, payload, { masked: true }));
          }
          continue;
        }
        if (opcode === 0x0a) continue;
        if (opcode === 0x8) {
          closed = true;
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          emitter.emit('close', { code, reason });
          socket.end();
          return;
        }

        const deliver = (op, data) => {
          if (op === 0x1) {
            try {
              const obj = JSON.parse(data.toString('utf8'));
              jsonMessages.push(obj);
              emitter.emit('json', obj);
            } catch { /* ignore non-JSON text */ }
          } else if (op === 0x2) {
            binaryMessages.push(data);
            emitter.emit('binary', data);
          }
        };

        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            deliver(opcode, payload);
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
          }
        } else if (opcode === 0x0 && fragOpcode !== null) {
          fragChunks.push(payload);
          if (fin) {
            const assembled = Buffer.concat(fragChunks);
            const op = fragOpcode;
            fragOpcode = null;
            fragChunks = [];
            deliver(op, assembled);
          }
        }
      }
    };

    const sendUpgrade = () => {
      const reqHeaders = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (bearerToken) reqHeaders.push(`Authorization: Bearer ${bearerToken}`);
      for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          reqHeaders.push(`${k}: ${String(v).trim()}`);
        }
      }
      socket.write(`${reqHeaders.join('\r\n')}\r\n\r\n`);
    };

    socket.on(isSecure ? 'secureConnect' : 'connect', sendUpgrade);

    socket.on('data', (chunk) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const idx = recvBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const statusLine = recvBuf.subarray(0, idx).toString('utf8').split('\r\n')[0] || '';
        if (!statusLine.startsWith('HTTP/1.1 101')) {
          return failConnect(new Error(`WebSocket upgrade rejected: ${statusLine}`));
        }
        upgraded = true;
        settled = true;
        clearTimeout(connectTimer);
        recvBuf = recvBuf.subarray(idx + 4);

        const client = {
          jsonMessages,
          binaryMessages,
          isClosed: () => closed || socket.destroyed,
          sendJson(obj) {
            if (!closed && !socket.destroyed && socket.writable) {
              socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
            }
          },
          sendBinary(buf) {
            if (!closed && !socket.destroyed && socket.writable) {
              socket.write(encodeWsFrame(0x2, buf, { masked: true }));
            }
          },
          waitForJson(pred, waitTimeoutMs = timeoutMs, label = 'JSON message') {
            const hit = jsonMessages.find(pred);
            if (hit) return Promise.resolve(hit);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                emitter.off('json', onMsg);
                emitter.off('close', onClose);
                rej(new Error(`Timed out after ${waitTimeoutMs}ms waiting for ${label}`));
              }, waitTimeoutMs);
              timer.unref?.();
              const onMsg = (m) => {
                if (pred(m)) {
                  clearTimeout(timer);
                  emitter.off('json', onMsg);
                  emitter.off('close', onClose);
                  res(m);
                }
              };
              const onClose = ({ code, reason }) => {
                clearTimeout(timer);
                emitter.off('json', onMsg);
                emitter.off('close', onClose);
                rej(new Error(`WebSocket closed (code=${code}${reason ? `, reason=${reason}` : ''}) while waiting for ${label}`));
              };
              emitter.on('json', onMsg);
              emitter.on('close', onClose);
            });
          },
          close(code = 1000, reason = 'smoke_complete') {
            if (closed) return Promise.resolve();
            closed = true;
            return new Promise((res) => {
              if (socket.destroyed) return res();
              const finish = () => res();
              socket.once('close', finish);
              try {
                const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
                const closePayload = Buffer.allocUnsafe(2 + reasonBuf.length);
                closePayload.writeUInt16BE(code & 0xffff, 0);
                if (reasonBuf.length > 0) reasonBuf.copy(closePayload, 2);
                if (socket.writable) {
                  socket.write(encodeWsFrame(0x8, closePayload, { masked: true }));
                  socket.end();
                } else {
                  socket.destroy();
                }
              } catch {
                socket.destroy();
              }
              const forceTimer = setTimeout(() => {
                socket.destroy();
                res();
              }, 1000);
              forceTimer.unref?.();
            });
          },
        };
        resolve(client);
        parseFrames();
      } else {
        parseFrames();
      }
    });

    socket.on('error', (err) => {
      if (!settled) return failConnect(err);
      closed = true;
      emitter.emit('close', { code: 1006, reason: err?.message || 'socket error' });
    });

    socket.on('close', () => {
      if (!settled) return failConnect(new Error('Socket closed before WebSocket upgrade completed'));
      if (!closed) {
        closed = true;
        emitter.emit('close', { code: 1006, reason: 'socket closed' });
      }
    });
  });
}

async function fetchJson(url, { headers = {}, timeoutMs = 10_000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`HTTP request timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: ac.signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch { /* non-JSON */ }
    return { status: res.status, ok: res.ok, json, text };
  } finally {
    clearTimeout(timer);
  }
}

export async function runCloudSmokeTest({
  url,
  mode = 'echo',
  expectedGlobalMode = 'agent',
  deviceId = `smoke-cloud-${crypto.randomBytes(4).toString('hex')}`,
  audioPath = '',
  speechFrames = 20,
  silenceFrames = 20,
  frameIntervalMs = 60,
  timeoutMs = 20_000,
  allowEmptyStt = false,
  checkOta = false,
  env = process.env,
} = {}) {
  const cleanUrl = String(url || env.STACKCHAN_GATEWAY_URL || '').trim().replace(/\/+$/, '');
  if (!cleanUrl) {
    throw new Error('Gateway URL is required (--url https://... or STACKCHAN_GATEWAY_URL).');
  }
  const baseUrl = new URL(cleanUrl);
  if (!['http:', 'https:'].includes(baseUrl.protocol)) {
    throw new Error(`Unsupported gateway URL protocol: ${baseUrl.protocol}`);
  }

  const normalizedMode = String(mode || 'echo').trim().toLowerCase();
  if (!VALID_SMOKE_MODES.has(normalizedMode)) {
    throw new Error(`--mode must be one of: ${Array.from(VALID_SMOKE_MODES).join(', ')}.`);
  }
  const normalizedExpectedGlobal = String(expectedGlobalMode || 'agent').trim().toLowerCase();
  if (!VALID_GLOBAL_MODES.has(normalizedExpectedGlobal)) {
    throw new Error(`--expected-global-mode must be one of: ${Array.from(VALID_GLOBAL_MODES).join(', ')}.`);
  }

  const deviceToken = String(env.STACKCHAN_DEVICE_TOKEN || '').trim();
  const controlToken = String(env.STACKCHAN_CONTROL_TOKEN || '').trim();
  const otaToken = String(env.STACKCHAN_OTA_TOKEN || '').trim();
  const wsToken = deviceToken || controlToken;
  const secrets = [deviceToken, controlToken, otaToken].filter(Boolean);

  const healthUrl = `${cleanUrl}/health`;
  const healthHeaders = controlToken ? { Authorization: `Bearer ${controlToken}` } : {};
  const wsProto = baseUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  const wsUrl = `${wsProto}//${baseUrl.host}${basePath}/ws?deviceId=${encodeURIComponent(deviceId)}&pipelineMode=${encodeURIComponent(normalizedMode)}`;

  const summary = {
    ok: false,
    gatewayOrigin: baseUrl.origin,
    deviceId,
    smokeMode: normalizedMode,
    expectedGlobalMode: normalizedExpectedGlobal,
    checks: {},
  };

  let ws = null;
  try {
    // 1. Initial /health check
    const initialHealthRes = await fetchJson(healthUrl, { headers: healthHeaders, timeoutMs });
    if (initialHealthRes.status !== 200 || !initialHealthRes.json || initialHealthRes.json.ok !== true) {
      throw new Error(`GET /health failed: HTTP ${initialHealthRes.status}`);
    }
    const initialHealth = initialHealthRes.json;
    if (initialHealth.pipelineMode !== normalizedExpectedGlobal) {
      throw new Error(`Expected initial global pipelineMode="${normalizedExpectedGlobal}", got "${initialHealth.pipelineMode}"`);
    }
    summary.checks.initialHealth = {
      ok: true,
      pipelineMode: initialHealth.pipelineMode,
      speechConfigured: Boolean(initialHealth.speechConfigured),
      speechProvider: initialHealth.speechProvider || '',
      connectedDevicesCount: Array.isArray(initialHealth.connectedDevices) ? initialHealth.connectedDevices.length : 0,
    };

    // Optional /xiaozhi/ota/ check when STACKCHAN_OTA_TOKEN or --check-ota is provided
    if (otaToken || checkOta) {
      const otaHeaders = otaToken ? { Authorization: `Bearer ${otaToken}` } : {};
      const otaRes = await fetchJson(`${cleanUrl}/xiaozhi/ota/`, { headers: otaHeaders, timeoutMs });
      if (otaRes.status !== 200 || typeof otaRes.json?.websocket?.url !== 'string') {
        throw new Error(`GET /xiaozhi/ota/ failed: HTTP ${otaRes.status}`);
      }
      summary.checks.ota = {
        ok: true,
        websocketUrl: otaRes.json.websocket.url,
        hasTokenField: Boolean(otaRes.json.websocket.token),
      };
    }

    // 2. Build Opus utterance & connect isolated synthetic deviceId over /ws (v1)
    const utterance = await buildSmokeOpusUtterance({
      audioPath,
      speechFrames,
      silenceFrames,
      sampleRate: 16000,
      frameDurationMs: 60,
    });

    ws = await connectRawWebSocket({
      wsUrl,
      bearerToken: wsToken,
      headers: {
        'X-Device-Id': deviceId,
        'X-Pipeline-Mode': normalizedMode,
      },
      timeoutMs,
    });

    ws.sendJson({
      type: 'hello',
      version: 1,
      transport: 'websocket',
      audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
    });
    const helloReply = await ws.waitForJson((m) => m.type === 'hello', timeoutMs, 'hello reply');

    // Verify per-device isolation while connected
    const connectedHealthRes = await fetchJson(healthUrl, { headers: healthHeaders, timeoutMs });
    if (connectedHealthRes.status !== 200 || !connectedHealthRes.json?.ok) {
      throw new Error(`GET /health while connected failed: HTTP ${connectedHealthRes.status}`);
    }
    const connectedHealth = connectedHealthRes.json;
    if (connectedHealth.pipelineMode !== normalizedExpectedGlobal) {
      throw new Error(`Global pipelineMode mutated while connected: got "${connectedHealth.pipelineMode}"`);
    }
    const syntheticEntry = (connectedHealth.connectedDevices || []).find((d) => d.deviceId === deviceId);
    if (!syntheticEntry) {
      throw new Error(`Synthetic device "${deviceId}" not found in /health connectedDevices`);
    }
    if (syntheticEntry.pipelineMode !== normalizedMode || syntheticEntry.pipelineModeOverride !== normalizedMode) {
      throw new Error(
        `Per-device mode isolation mismatch for "${deviceId}": pipelineMode=${syntheticEntry.pipelineMode}, override=${syntheticEntry.pipelineModeOverride}`,
      );
    }

    summary.checks.connectAndIsolate = {
      ok: true,
      protocolVersion: helloReply.version,
      audioSource: utterance.audioSource,
      globalPipelineMode: connectedHealth.pipelineMode,
      devicePipelineMode: syntheticEntry.pipelineMode,
      devicePipelineModeOverride: syntheticEntry.pipelineModeOverride,
    };

    // 3. Stream listen:start(auto) + Opus speech frames + trailing silence
    ws.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
    const allPackets = [...utterance.speechPackets, ...utterance.silencePackets];
    for (const pkt of allPackets) {
      if (ws.isClosed()) break;
      ws.sendBinary(pkt);
      if (frameIntervalMs > 0) await sleep(frameIntervalMs);
    }

    const sttMsg = await ws.waitForJson((m) => m.type === 'stt', timeoutMs, 'stt transcript');
    const sttText = String(sttMsg.text || '').trim();

    if (!sttText && !allowEmptyStt) {
      throw new Error(
        `STT returned empty text in ${normalizedMode} mode. Pass --audio <speech.wav|ogg> with a real spoken phrase for cloud STT, or --allow-empty-stt.`,
      );
    }
    if (normalizedMode === 'echo' && sttText) {
      await ws.waitForJson((m) => m.type === 'tts' && m.state === 'stop', timeoutMs, 'tts stop');
      if (ws.binaryMessages.length === 0) {
        throw new Error('Expected downlink raw Opus binary packets in echo mode, received 0');
      }
    }

    // Check /health diagnostics before disconnecting so device metrics are visible
    const postTurnHealthRes = await fetchJson(healthUrl, { headers: healthHeaders, timeoutMs });
    if (postTurnHealthRes.status !== 200 || !postTurnHealthRes.json?.ok) {
      throw new Error(`GET /health after turn failed: HTTP ${postTurnHealthRes.status}`);
    }
    const postTurnHealth = postTurnHealthRes.json;
    if (postTurnHealth.pipelineMode !== normalizedExpectedGlobal) {
      throw new Error(`Global pipelineMode mutated after turn: got "${postTurnHealth.pipelineMode}"`);
    }
    const diag = postTurnHealth.lastDiagnostics || {};
    const postDeviceEntry = (postTurnHealth.connectedDevices || []).find((d) => d.deviceId === deviceId);
    if (!postDeviceEntry || !(postDeviceEntry.uplinkFrames > 0)) {
      throw new Error(`Expected uplinkFrames > 0 for "${deviceId}" in /health`);
    }
    if (!diag.lastSttAt) {
      throw new Error('Expected /health lastDiagnostics.lastSttAt to be populated after STT');
    }
    if (typeof diag.lastVadRms !== 'number' || typeof diag.peakVadRms !== 'number') {
      throw new Error(
        `Expected numeric VAD RMS diagnostics in /health, got lastVadRms=${diag.lastVadRms}, peakVadRms=${diag.peakVadRms}`,
      );
    }
    if (normalizedMode === 'echo' && sttText) {
      if (!(postDeviceEntry.downlinkPackets > 0)) {
        throw new Error(`Expected downlinkPackets > 0 for "${deviceId}" in /health, got ${postDeviceEntry.downlinkPackets}`);
      }
    }

    summary.checks.roundTrip = {
      ok: true,
      sttTextLength: sttText.length,
      sttNonEmpty: Boolean(sttText),
      uplinkFramesSent: allPackets.length,
      uplinkFramesReported: postDeviceEntry.uplinkFrames,
      downlinkPacketsReceived: ws.binaryMessages.length,
      downlinkPacketsReported: postDeviceEntry.downlinkPackets,
      lastVadRms: diag.lastVadRms,
      peakVadRms: diag.peakVadRms,
      lastSttAt: diag.lastSttAt,
      lastTtsPackets: diag.lastTtsPackets ?? 0,
    };

    // 4. Disconnect cleanly and verify synthetic device is removed & global pipelineMode intact
    await ws.close(1000, 'smoke_complete');
    ws = null;

    let removed = false;
    let finalHealth = null;
    const deadline = Date.now() + Math.min(timeoutMs, 5000);
    while (Date.now() < deadline) {
      const res = await fetchJson(healthUrl, { headers: healthHeaders, timeoutMs: Math.min(timeoutMs, 3000) });
      if (res.status === 200 && res.json?.ok) {
        finalHealth = res.json;
        if (!(finalHealth.connectedDevices || []).some((d) => d.deviceId === deviceId)) {
          removed = true;
          break;
        }
      }
      await sleep(50);
    }
    if (!removed) {
      throw new Error(`Synthetic device "${deviceId}" remained in /health connectedDevices after disconnect`);
    }
    if (finalHealth.pipelineMode !== normalizedExpectedGlobal) {
      throw new Error(`Global pipelineMode changed after disconnect: got "${finalHealth.pipelineMode}"`);
    }

    summary.checks.disconnectCleanup = {
      ok: true,
      deviceRemoved: true,
      globalPipelineMode: finalHealth.pipelineMode,
      remainingDevicesCount: (finalHealth.connectedDevices || []).length,
    };
    summary.ok = true;
    return summary;
  } catch (err) {
    const safeErr = new Error(redactSecrets(err?.message || String(err), secrets));
    safeErr.summary = summary;
    throw safeErr;
  } finally {
    if (ws) {
      await ws.close(1000, 'smoke_cleanup').catch(() => {});
    }
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--url' && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (arg === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i];
    } else if (arg === '--expected-global-mode' && argv[i + 1]) {
      opts.expectedGlobalMode = argv[++i];
    } else if (arg === '--device-id' && argv[i + 1]) {
      opts.deviceId = argv[++i];
    } else if (arg === '--audio' && argv[i + 1]) {
      opts.audioPath = argv[++i];
    } else if (arg === '--speech-frames' && argv[i + 1]) {
      opts.speechFrames = Number(argv[++i]);
    } else if (arg === '--silence-frames' && argv[i + 1]) {
      opts.silenceFrames = Number(argv[++i]);
    } else if (arg === '--frame-interval-ms' && argv[i + 1]) {
      opts.frameIntervalMs = Number(argv[++i]);
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      opts.timeoutMs = Number(argv[++i]);
    } else if (arg === '--allow-empty-stt') {
      opts.allowEmptyStt = true;
    } else if (arg === '--check-ota') {
      opts.checkOta = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log([
    'Usage: node adapters/stackchan-gateway/scripts/smoke-cloud.mjs --url <https://...> [options]',
    '',
    'Options:',
    '  --url <url>                   Deployed gateway base URL (or STACKCHAN_GATEWAY_URL)',
    '  --mode <echo|stt_only>        Isolated per-device mode (default: echo)',
    '  --expected-global-mode <mode> Expected untouched global pipelineMode (default: agent)',
    '  --device-id <id>              Synthetic test deviceId (default: smoke-cloud-<rand>)',
    '  --audio <path>                Optional .wav/.mp3/.ogg/.opus speech fixture',
    '  --frame-interval-ms <ms>      Uplink frame pacing interval in ms (default: 60)',
    '  --speech-frames <n>           Synthetic speech frames when --audio omitted (default: 20)',
    '  --silence-frames <n>          Trailing silence frames for VAD stop (default: 20)',
    '  --timeout-ms <ms>             Per-step timeout in ms (default: 20000)',
    '  --allow-empty-stt             Do not fail if STT returns empty text',
    '  --check-ota                   Also verify GET /xiaozhi/ota/',
    '  --json                        Output JSON only',
    '',
    'Environment variables (never printed):',
    '  STACKCHAN_DEVICE_TOKEN        Bearer token for /ws authentication',
    '  STACKCHAN_CONTROL_TOKEN       Alternative Bearer token for /ws authentication',
    '  STACKCHAN_OTA_TOKEN           Optional Bearer token for /xiaozhi/ota/ check',
  ].join('\n'));
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printUsage();
    return;
  }
  const result = await runCloudSmokeTest(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const rt = result.checks.roundTrip;
    console.log(
      `[stackchan-smoke] PASS ${result.gatewayOrigin} device=${result.deviceId} mode=${result.smokeMode} `
      + `globalMode=${result.checks.disconnectCleanup.globalPipelineMode} `
      + `vadRms=${rt.lastVadRms}/${rt.peakVadRms} downlinkPackets=${rt.downlinkPacketsReported}`,
    );
    console.log(JSON.stringify(result, null, 2));
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    const secrets = [
      process.env.STACKCHAN_DEVICE_TOKEN,
      process.env.STACKCHAN_CONTROL_TOKEN,
      process.env.STACKCHAN_OTA_TOKEN,
    ].filter(Boolean);
    const safeMsg = redactSecrets(err?.message || String(err), secrets);
    console.error(`[stackchan-smoke] FAIL: ${safeMsg}`);
    process.exit(1);
  });
}
