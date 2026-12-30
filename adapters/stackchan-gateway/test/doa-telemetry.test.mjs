import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { createHardwareController } from '../src/deviceSpeaker.mjs';
import { createSpeakerGazeController, GAZE_ARBITRATION_MODES } from '../src/speakerGaze.mjs';
import { createDoaTelemetryStore, summarizeDoaSamples } from '../src/doaTelemetry.mjs';
import { createTurnTraceStore, normalizeTurnTraceRecord } from '../src/turnTrace.mjs';
import { createFirmwareCache, sanitizeFirmwareManifest } from '../src/firmwareCache.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createSpeechProvider } from '../src/speech.mjs';
import { createHttpControlClient, createStackChanMcpServer, MCP_TOOLS } from '../src/mcpServer.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';
import { parseDoaEvaluationInput, renderDoaMarkdownReport, runEvalDoaCli } from '../scripts/eval-doa.mjs';

const SKIN_RGB = [215, 165, 130];
const BG_RGB = [20, 30, 50];

function makeRgbFrame(width, height, rects = []) {
  const buf = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i += 1) {
    buf[i * 3] = BG_RGB[0];
    buf[i * 3 + 1] = BG_RGB[1];
    buf[i * 3 + 2] = BG_RGB[2];
  }
  for (const rect of rects) {
    const x0 = Math.max(0, Math.floor(rect.x * width));
    const x1 = Math.min(width, Math.ceil((rect.x + rect.w) * width));
    const y0 = Math.max(0, Math.floor(rect.y * height));
    const y1 = Math.min(height, Math.ceil((rect.y + rect.h) * height));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const idx = (y * width + x) * 3;
        buf[idx] = SKIN_RGB[0];
        buf[idx + 1] = SKIN_RGB[1];
        buf[idx + 2] = SKIN_RGB[2];
      }
    }
  }
  return buf;
}

function encodeClientWsFrame(opcode, payloadBuf) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
  else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function connectMockDevice({ port, token, deviceId }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const key = crypto.randomBytes(16).toString('base64');
    const textMessages = [];
    const textListeners = new Set();
    let upgraded = false;
    let buf = Buffer.alloc(0);

    const parseFrames = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1) {
          try {
            const parsed = JSON.parse(payload.toString('utf8'));
            textMessages.push(parsed);
            for (const fn of textListeners) fn(parsed);
          } catch { /* ignore */ }
        } else if (opcode === 0x9) {
          socket.write(encodeClientWsFrame(0x0a, payload));
        }
      }
    };

    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(
        `GET /ws?token=${encodeURIComponent(token)}&deviceId=${encodeURIComponent(deviceId)} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        upgraded = true;
        buf = buf.subarray(idx + 4);
        resolve({
          textMessages,
          onJson: (fn) => { textListeners.add(fn); return () => textListeners.delete(fn); },
          sendJson: (obj) => socket.write(encodeClientWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'))),
          waitForJson: (pred, timeoutMs = 4000) => {
            const existing = textMessages.find(pred);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const t = setTimeout(() => { textListeners.delete(onMsg); rej(new Error('Timed out waiting for WS JSON')); }, timeoutMs);
              const onMsg = (m) => { if (pred(m)) { clearTimeout(t); textListeners.delete(onMsg); res(m); } };
              textListeners.add(onMsg);
            });
          },
          close: () => { try { socket.destroy(); } catch {} },
        });
      }
      parseFrames();
    });
  });
}

test('hardwareCtrl.getDoaStatus and setDoaTracking parse firmware JSON, preserve partial writes, and safely degrade on legacy firmware', async () => {
  const devices = new Map();
  const hw = createHardwareController({ devices, logger: { debug() {}, warn() {} } });

  const sentCalls = [];
  let firmwareState = {
    enabled: true, invert: false, cooldown_ms: 2400, yaw: -32, lag: -1.85,
    ild_db: 4.2, ncc: 0.78, mic1_rms: 940, mic2_rms: 580, updates: 12,
  };
  const makeMockDev = (id, { mcpSupported = true, mcpTools = null, responder = null } = {}) => {
    const dev = {
      id,
      mcpSupported,
      mcpTools,
      conn: {
        readyState: 'open',
        sendJson: (msg) => {
          sentCalls.push(msg);
          if (msg.type === 'mcp' && responder) {
            queueMicrotask(() => {
              const reply = responder(msg.payload);
              if (reply) hw.handleMcpResponse(dev, reply);
            });
          }
        },
      },
    };
    devices.set(id, dev);
    return dev;
  };

  // 1. Modern 1.6.2.25 firmware (no turns field) -> normalized cleanly + partial write preserves enabled/cooldown_ms
  const dev1 = makeMockDev('dev-doa', {
    mcpTools: new Set(['self.robot.get_doa_status', 'self.robot.set_doa_tracking']),
    responder: (req) => {
      if (req.params?.name === 'self.robot.get_doa_status') {
        return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(firmwareState) }] } };
      }
      if (req.params?.name === 'self.robot.set_doa_tracking') {
        firmwareState = {
          ...firmwareState,
          enabled: req.params.arguments.enabled,
          invert: req.params.arguments.invert,
          cooldown_ms: req.params.arguments.cooldown_ms,
        };
        return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'true' }] } };
      }
      return null;
    },
  });

  const st1 = await hw.getDoaStatus(dev1);
  assert.equal(st1.ok, true);
  assert.equal(st1.available, true);
  assert.equal(st1.yaw, -32);
  assert.equal(st1.lag, -1.85);
  assert.equal(st1.ildDb, 4.2);
  assert.equal(st1.ncc, 0.78);
  assert.equal(st1.mic1Rms, 940);
  assert.equal(st1.mic2Rms, 580);
  assert.equal(st1.cooldownMs, 2400);
  assert.equal(st1.updates, 12);
  assert.equal('turns' in st1, false);

  // Partial update: only invert=true -> preserves enabled=true and cooldownMs=2400
  const setPartial = await hw.setDoaTracking(dev1, { invert: true });
  assert.deepEqual(setPartial, { ok: true, available: true, enabled: true, invert: true, cooldownMs: 2400 });
  assert.equal(firmwareState.cooldown_ms, 2400);
  assert.equal(firmwareState.invert, true);
  assert.equal(firmwareState.enabled, true);

  // Validation errors & clamping
  assert.equal((await hw.setDoaTracking(dev1, {})).ok, false);
  assert.equal((await hw.setDoaTracking(dev1, { enabled: 'yes' })).ok, false);
  assert.equal((await hw.setDoaTracking(dev1, { cooldownMs: 'fast' })).ok, false);
  const clamped = await hw.setDoaTracking(dev1, { enabled: false, invert: false, cooldownMs: 50 });
  assert.equal(clamped.ok, true);
  assert.equal(clamped.cooldownMs, 300);

  // 2. Legacy firmware missing DOA tools in mcpTools -> immediate safe degradation without sending MCP RPC
  sentCalls.length = 0;
  const legacyDev = makeMockDev('dev-legacy', { mcpTools: new Set(['self.robot.set_head_angles']) });
  const legacyStatus = await hw.getDoaStatus(legacyDev);
  assert.deepEqual({ ok: legacyStatus.ok, available: legacyStatus.available, reason: legacyStatus.reason }, { ok: false, available: false, reason: 'unsupported' });
  const legacySet = await hw.setDoaTracking(legacyDev, { enabled: true });
  assert.equal(legacySet.ok, false);
  assert.equal(legacySet.unsupported, true);
  assert.equal(sentCalls.length, 0);

  // 3. Unknown tool RPC error fallback (when mcpTools wasn't discovered yet)
  const rpcErrDev = makeMockDev('dev-unknown', {
    responder: (req) => ({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Unknown tool: self.robot.get_doa_status' } }),
  });
  const unknownRes = await hw.getDoaStatus(rpcErrDev);
  assert.equal(unknownRes.available, false);
  assert.equal(unknownRes.reason, 'unsupported');

  // 4. Disconnected & non-MCP degradation
  const nonMcp = makeMockDev('dev-nomcp', { mcpSupported: false });
  assert.equal((await hw.getDoaStatus(nonMcp)).reason, 'unsupported');
  nonMcp.conn.readyState = 'closed';
  assert.equal((await hw.getDoaStatus(nonMcp)).reason, 'device_disconnected');
});

test('speakerGaze arbitration modes: doa_only skips capture, doa_then_visual preserves DOA on no_face/deadband and tracks overrides, visual_only tracks directly', async () => {
  assert.deepEqual([...GAZE_ARBITRATION_MODES], ['doa_then_visual', 'doa_only', 'visual_only']);
  const moves = [];
  let streamCalls = 0;
  let frameKind = 'no_face';

  const gaze = createSpeakerGazeController({
    moveHead: (cmd) => moves.push(cmd),
    setCameraStream: () => { streamCalls += 1; return { ok: true, deviceCount: 1 }; },
    isCameraStreaming: () => false,
    waitForFrame: async () => [{ data: Buffer.from([0xff, 0xd8, 0xff]) }],
    decodeJpeg: async () => {
      if (frameKind === 'no_face') return makeRgbFrame(64, 48, []);
      if (frameKind === 'center_small') return makeRgbFrame(64, 48, [{ x: 0.43, y: 0.34, w: 0.18, h: 0.2 }]);
      return makeRgbFrame(64, 48, [{ x: 0.76, y: 0.18, w: 0.2, h: 0.22 }]);
    },
    arbitrationMode: 'doa_only',
    doaVisualMinDeltaDeg: 6,
    scanCooldownMs: 0,
    logger: { warn() {} },
  });
  const dev = { id: 'sc-arb', mcpSupported: true, conn: { readyState: 'open' } };

  // 1. doa_only: zero camera capture, preserves DOA yaw
  gaze.recordDoaYaw(dev.id, -35, { turned: true });
  const doaOnlyRes = await gaze.trackSpeakerVisually(dev);
  assert.equal(doaOnlyRes.ok, false);
  assert.equal(doaOnlyRes.reason, 'doa_only');
  assert.equal(streamCalls, 0);
  assert.equal(gaze.getTarget(dev.id).yaw, -35);
  assert.equal(gaze.getTarget(dev.id).lastSource, 'doa');

  // 2. doa_then_visual + no_face: must NOT snap back to 0°
  assert.equal(gaze.setArbitrationMode('doa_then_visual').ok, true);
  gaze.beginTurn(dev.id);
  gaze.recordDoaYaw(dev.id, -30, { turned: true });
  frameKind = 'no_face';
  const noFaceRes = await gaze.trackSpeakerVisually(dev);
  assert.equal(noFaceRes.ok, true);
  assert.equal(noFaceRes.found, false);
  assert.equal(noFaceRes.reason, 'no_face');
  assert.equal(moves.length, 0);
  assert.equal(gaze.getTarget(dev.id).yaw, -30);
  assert.equal(gaze.getTarget(dev.id).lastSource, 'doa');
  assert.equal(gaze.getTurnSnapshot(dev.id).finalHead.visualOverrodeDoa, false);

  // 3. doa_then_visual + centered face within DOA deadband: avoids fighting servo
  gaze.beginTurn(dev.id);
  gaze.recordDoaYaw(dev.id, -30, { turned: true });
  frameKind = 'center_small';
  const withinRes = await gaze.trackSpeakerVisually(dev);
  assert.equal(withinRes.ok, true);
  assert.equal(withinRes.found, true);
  assert.equal(withinRes.reason, 'within_doa_deadband');
  assert.equal(withinRes.visualOverrodeDoa, false);
  assert.equal(moves.length, 0);
  assert.equal(gaze.getTarget(dev.id).lastSource, 'doa');

  // 4. doa_then_visual + clear face offset beyond deadband: fine-tunes and increments visualOverrideCount
  gaze.beginTurn(dev.id);
  gaze.recordDoaYaw(dev.id, -30, { turned: true });
  frameKind = 'right_far';
  const overrideRes = await gaze.trackSpeakerVisually(dev);
  assert.equal(overrideRes.ok, true);
  assert.equal(overrideRes.found, true);
  assert.equal(overrideRes.source, 'visual');
  assert.equal(overrideRes.visualOverrodeDoa, true);
  assert.equal(moves.length, 1);
  assert.equal(gaze.getTarget(dev.id).lastSource, 'visual');
  assert.equal(gaze.getTarget(dev.id).visualOverrideCount, 1);
  assert.equal(gaze.getTurnSnapshot(dev.id).finalHead.visualOverrodeDoa, true);

  // 5. visual_only: moves directly without counting as DOA override
  assert.equal(gaze.setArbitrationMode('visual_only').ok, true);
  gaze.beginTurn(dev.id);
  gaze.recordDoaYaw(dev.id, 40, { turned: true }); // ignored for yaw mutation in visual_only
  const visOnlyRes = await gaze.trackSpeakerVisually(dev);
  assert.equal(visOnlyRes.ok, true);
  assert.equal(visOnlyRes.found, true);
  assert.equal(visOnlyRes.visualOverrodeDoa, false);
  assert.equal(gaze.getTarget(dev.id).visualOverrideCount, 1);
});

test('summarizeDoaSamples computes accuracy, silent false-trigger rate, invertSuspected, visual agreement, and recommendations', () => {
  const mkSample = (overrides) => ({
    ts: '2026-12-30T10:00:00.000Z',
    deviceId: 'sc-1',
    trigger: 'turn',
    listenState: 'ambient',
    turnDecision: 'replied',
    arbitrationMode: 'doa_then_visual',
    doa: { available: true, enabled: true, invert: false, cooldownMs: 1500, yaw: -35, lag: -2.0, ildDb: 4.0, ncc: 0.8, mic1Rms: 900, mic2Rms: 500, updates: 1, deltaUpdates: 1, turns: 1, deltaTurns: 1, turnTriggered: true },
    visual: { attempted: true, found: true, yaw: -30, latencyMs: 120, reason: 'ok' },
    finalHead: { yaw: -30, source: 'visual', visualOverrodeDoa: false },
    ...overrides,
  });

  const goodSummary = summarizeDoaSamples([
    mkSample({ trigger: 'mark', groundTruth: 'left', turnDecision: 'doa_mark', doa: { available: true, enabled: true, yaw: -40, updates: 1, deltaUpdates: 1, turnTriggered: true } }),
    mkSample({ trigger: 'mark', groundTruth: 'center', turnDecision: 'doa_mark', doa: { available: true, enabled: true, yaw: 2, updates: 2, deltaUpdates: 1, turnTriggered: false }, visual: { attempted: true, found: true, yaw: 0, latencyMs: 100 } }),
    mkSample({ trigger: 'mark', groundTruth: 'right', turnDecision: 'doa_mark', doa: { available: true, enabled: true, yaw: 38, updates: 3, deltaUpdates: 1, turnTriggered: true }, visual: { attempted: true, found: true, yaw: 35, latencyMs: 110 } }),
    mkSample({ trigger: 'turn', turnDecision: 'replied', doa: { available: true, enabled: true, yaw: -32, updates: 4, deltaUpdates: 1, turns: 3, deltaTurns: 1, turnTriggered: true } }),
    mkSample({ trigger: 'turn', turnDecision: 'silent', doa: { available: true, enabled: true, yaw: 0, updates: 4, deltaUpdates: 0, turns: 3, deltaTurns: 0, turnTriggered: false }, visual: { attempted: false, found: false, yaw: null } }),
    mkSample({ trigger: 'turn', turnDecision: 'ambient_drop', doa: { available: true, enabled: true, yaw: 0, updates: 5, deltaUpdates: 1, turns: 3, deltaTurns: 0, turnTriggered: false }, visual: { attempted: false, found: false, yaw: null } }),
  ]);

  assert.equal(goodSummary.groundTruth.directionalAccuracy, 1);
  assert.equal(goodSummary.groundTruth.invertSuspected, false);
  assert.equal(goodSummary.effectiveTurnTriggerRate, 1);
  assert.equal(goodSummary.silentTurns, 2);
  assert.equal(goodSummary.silentFalseTriggerRate, 0);
  assert.equal(goodSummary.visualAgreeRate, 1);
  assert.equal(goodSummary.recommendation.verdict, 'keep_doa_only');

  // Inverted polarity detection
  const invertedSummary = summarizeDoaSamples([
    mkSample({ trigger: 'mark', groundTruth: 'left', doa: { available: true, enabled: true, yaw: 36, updates: 1, deltaUpdates: 1 } }),
    mkSample({ trigger: 'mark', groundTruth: 'right', doa: { available: true, enabled: true, yaw: -38, updates: 2, deltaUpdates: 1 } }),
    mkSample({ trigger: 'mark', groundTruth: 'left', doa: { available: true, enabled: true, yaw: 32, updates: 3, deltaUpdates: 1 } }),
  ]);
  assert.equal(invertedSummary.groundTruth.invertSuspected, true);
  assert.equal(invertedSummary.recommendation.verdict, 'invert_polarity');

  // Bounded rolling buffer cap & reset
  const store = createDoaTelemetryStore({ maxSamplesPerDevice: 12 });
  for (let i = 0; i < 20; i += 1) {
    store.record(mkSample({ deviceId: 'dev-a', doa: { available: true, enabled: true, yaw: i, updates: i } }));
  }
  assert.equal(store.getRecent({ deviceId: 'dev-a', limit: 50 }).length, 12);
  assert.equal(store.reset('dev-a'), 12);
  assert.equal(store.getRecent({ deviceId: 'dev-a', limit: 50 }).length, 0);
});

test('gateway loopback: zero-blocking async DOA trace on replied/silent turns, /control/doa auth & actions, MCP tools, and zero privacy/note/media persistence', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-doa-gw-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const traceFile = path.join(tmpDir, 'stackchan-turn-trace.jsonl');

  let turnSeq = 0;
  let heldDoaResolver = null;
  let holdNextDoa = false;
  let mockDoa = {
    enabled: true, invert: false, cooldown_ms: 1500, yaw: 0, lag: 0,
    ild_db: 0, ncc: 0.72, mic1_rms: 700, mic2_rms: 680, updates: 1, turns: 0,
  };
  const setDoaCalls = [];

  const cachedFirmware = {
    version: '1.6.2.26',
    sha256: 'a'.repeat(64),
    size: 123456,
    sourceCommit: '9ed8cb2dc9bada374603d9c49cdb6e9dbebe859b',
    enabledPatches: { dualMicDoa: true, networkAlert: true, cameraStream: true },
  };

  const gw = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-doa-tok',
    controlToken: 'ctrl-doa-tok',
    defaultSessionId: 's_doa_1',
    turnTraceFile: traceFile,
    lanPresenceProbe: false,
    visualGazeTracking: false,
    gazeArbitration: 'doa_then_visual',
    getCachedFirmware: () => cachedFirmware,
    speechProvider: createSpeechProvider({ provider: 'mock' }),
    hubClient: {
      sendTurn: async () => ({ turnId: `t_${++turnSeq}` }),
      subscribeTurnDeltas: async () => ({ close() {} }),
      waitForTurnReply: async () => (turnSeq === 1
        ? { status: 'completed', content: '好的，我看到了。' }
        : { status: 'completed', content: '[SILENT] 家人闲聊' }),
      stopTurn: async () => {},
    },
  });
  const addr = await gw.start();
  t.after(() => gw.stop());
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const dev = await connectMockDevice({ port: addr.port, token: 'dev-doa-tok', deviceId: 'sc-live-doa' });
  t.after(() => dev.close());

  dev.onJson((msg) => {
    if (msg.type !== 'mcp' || !msg.payload) return;
    const req = msg.payload;
    if (req.method === 'initialize') {
      dev.sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id: req.id, result: { serverInfo: { name: 'stackchan', version: '1.6.2.26' } } } });
    } else if (req.method === 'tools/list') {
      dev.sendJson({
        type: 'mcp',
        payload: {
          jsonrpc: '2.0',
          id: req.id,
          result: { tools: [{ name: 'self.robot.get_doa_status' }, { name: 'self.robot.set_doa_tracking' }, { name: 'self.robot.set_head_angles' }] },
        },
      });
    } else if (req.method === 'tools/call' && req.params?.name === 'self.robot.get_doa_status') {
      const reply = () => dev.sendJson({
        type: 'mcp',
        payload: { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(mockDoa) }] } },
      });
      if (holdNextDoa) {
        holdNextDoa = false;
        heldDoaResolver = reply;
      } else {
        reply();
      }
    } else if (req.method === 'tools/call' && req.params?.name === 'self.robot.set_doa_tracking') {
      setDoaCalls.push(req.params.arguments);
      mockDoa = { ...mockDoa, ...req.params.arguments };
      dev.sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'true' }] } } });
    }
  });

  dev.sendJson({ type: 'hello', version: 2, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000 } });
  await dev.waitForJson((m) => m.type === 'hello');
  // Wait for hello MCP discovery + initial DOA probe
  for (let i = 0; i < 40 && gw.getStatus().doa.summary.totalSamples === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(gw.getStatus().doa.devices[0].available, true);
  assert.equal(gw.getStatus().cachedFirmware.sourceCommit, cachedFirmware.sourceCommit);
  assert.equal(gw.getStatus().cachedFirmware.enabledPatches.dualMicDoa, true);

  // 1. Auth enforcement on /control/doa
  const unauthGet = await fetch(`${baseUrl}/control/doa`);
  assert.equal(unauthGet.status, 401);
  const unauthPost = await fetch(`${baseUrl}/control/doa`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(unauthPost.status, 401);

  // 2. Turn 1 (replied): HOLD get_doa_status response -> voice turn must finish without blocking,
  // and DOA-active listen:start must send pitch-only (yaw=-9999) so firmware DOA is never paused!
  dev.textMessages.length = 0;
  mockDoa = { ...mockDoa, yaw: 34, lag: 1.9, ild_db: -3.5, ncc: 0.84, updates: 4, turns: 1 };
  holdNextDoa = true;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  const listenHead = await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_head_angles');
  assert.equal(listenHead.payload.params.arguments.yaw, -9999, 'DOA-active listen:start must send pitch-only yaw=-9999');
  assert.equal(listenHead.payload.params.arguments.pitch, 22);
  dev.sendJson({ type: 'listen', state: 'stop', text: '小智你好' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(typeof heldDoaResolver, 'function', 'replied voice turn must finish BEFORE held get_doa_status resolves');
  heldDoaResolver();
  heldDoaResolver = null;
  await gw.flushDoaTelemetry();

  // 3. Turn 2 (silent): DOA falsely turned during family chat
  mockDoa = { ...mockDoa, yaw: -28, lag: -1.5, ild_db: 2.9, ncc: 0.65, updates: 7, turns: 2 };
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  dev.sendJson({ type: 'listen', state: 'stop', text: '一会儿吃什么' });
  await new Promise((r) => setTimeout(r, 80));
  await gw.flushDoaTelemetry();

  // 4. POST /control/doa action=mark with secret-looking note -> note must NEVER be persisted
  const markRes = await fetch(`${baseUrl}/control/doa`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ctrl-doa-tok', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'mark', groundTruth: 'left', note: 'PRIVATE_NOTE_MUST_NOT_PERSIST' }),
  });
  assert.equal(markRes.status, 200);
  const markData = await markRes.json();
  assert.equal(markData.ok, true);
  assert.equal(markData.sample.groundTruth, 'left');
  assert.equal('note' in markData.sample, false);

  // 5. Switch arbitrationMode -> visual_only syncs device DOA enabled=false
  const arbRes = await fetch(`${baseUrl}/control/doa`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ctrl-doa-tok', 'Content-Type': 'application/json' },
    body: JSON.stringify({ arbitrationMode: 'visual_only' }),
  });
  assert.equal(arbRes.status, 200);
  const arbData = await arbRes.json();
  assert.equal(arbData.arbitrationMode, 'visual_only');
  assert.equal(setDoaCalls.at(-1).enabled, false);

  // 6. MCP server tools robot.doa_status and robot.doa_control
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'robot.doa_status'));
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'robot.doa_control'));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const mcpOut = [];
  let outBuf = '';
  stdout.on('data', (c) => {
    outBuf += c.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) >= 0) { mcpOut.push(JSON.parse(outBuf.slice(0, idx))); outBuf = outBuf.slice(idx + 1); }
  });
  const mcp = createStackChanMcpServer({ client: createHttpControlClient({ baseUrl, controlToken: 'ctrl-doa-tok' }), input: stdin, output: stdout });
  mcp.start();
  t.after(() => mcp.stop());
  const callMcp = async (id, name, args) => {
    const before = mcpOut.length;
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    for (let i = 0; i < 80 && mcpOut.length === before; i += 1) await new Promise((r) => setTimeout(r, 15));
    return JSON.parse(mcpOut.at(-1).result.content[0].text);
  };
  const mcpCtrl = await callMcp(1, 'robot.doa_control', { arbitrationMode: 'doa_then_visual', enabled: true, invert: true, cooldownMs: 2000 });
  assert.equal(mcpCtrl.ok, true);
  assert.equal(mcpCtrl.arbitrationMode, 'doa_then_visual');
  assert.equal(setDoaCalls.at(-1).invert, true);
  assert.equal(setDoaCalls.at(-1).cooldown_ms, 2000);

  const mcpStatus = await callMcp(2, 'robot.doa_status', { probe: true, limit: 10 });
  assert.equal(mcpStatus.ok, true);
  assert.equal(mcpStatus.summary.effectiveTurns, 1);
  assert.equal(mcpStatus.summary.silentTurns, 1);
  assert.equal(mcpStatus.summary.silentFalseTriggerRate, 1);
  assert.equal(gw.getDiagnostics().doaTelemetry.summary.effectiveTurns, 1);

  // 7. Verify turn-trace.jsonl persistence, 0600 permissions, correlated DOA/gaze, and zero note/audio/image persistence
  await new Promise((r) => setTimeout(r, 60));
  const rawTrace = fs.readFileSync(traceFile, 'utf8');
  assert.equal(rawTrace.includes('PRIVATE_NOTE_MUST_NOT_PERSIST'), false);
  const traceLines = rawTrace.trim().split('\n').map((l) => JSON.parse(l));
  const repliedRec = traceLines.find((r) => r.decision === 'replied');
  const silentRec = traceLines.find((r) => r.decision === 'silent');
  const markRec = traceLines.find((r) => r.decision === 'doa_mark');
  assert.ok(repliedRec?.doa?.available === true && repliedRec.doa.deltaUpdates === 3 && repliedRec.doa.turnTriggered === true);
  assert.ok(silentRec?.doa?.available === true && silentRec.doa.deltaUpdates === 3 && silentRec.doa.turnTriggered === true);
  assert.ok(markRec?.groundTruth === 'left' && markRec.doa?.available === true);
  assert.equal('audioBytes' in repliedRec.doa, false);
  assert.equal('jpeg' in repliedRec.gaze, false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(traceFile).mode & 0o777, 0o600);
  }
});

test('firmwareCache sanitizes, persists, reloads, and backfills sourceCommit and enabledPatches provenance', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-fw-prov-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const bin = Buffer.concat([Buffer.from([0xe9]), Buffer.alloc(127, 7)]);
  const sha256 = crypto.createHash('sha256').update(bin).digest('hex');
  const manifestUrl = 'https://fw.example.test/firmware-manifest.json';

  const sanitized = sanitizeFirmwareManifest({
    version: '1.6.2.26',
    sha256,
    appFile: 'stackchan-app.bin',
    sourceCommit: 'ABCDEF1234567890abcdef1234567890abcdef12',
    upstreamSha: '1234567890abcdef',
    builtAt: '2026-12-30T10:00:00Z',
    enabledPatches: { dualMicDoa: true, voiceBargeIn: false, badValue: 'yes', 'bad key': true },
  }, manifestUrl);
  assert.equal(sanitized.sourceCommit, 'abcdef1234567890abcdef1234567890abcdef12');
  assert.equal(sanitized.upstreamSha, '1234567890abcdef');
  assert.deepEqual(sanitized.enabledPatches, { dualMicDoa: true, voiceBargeIn: false });

  // First refresh without provenance (legacy manifest), then second refresh with provenance backfills cleanly
  let currentManifest = { version: '1.6.2.25', sha256, appFile: 'stackchan-app.bin' };
  const fetchImpl = async (url) => (url === manifestUrl
    ? { ok: true, json: async () => currentManifest }
    : { ok: true, arrayBuffer: async () => bin });

  const cache1 = createFirmwareCache({ cacheDir, manifestUrl, fetchImpl, logger: { log() {}, warn() {} } });
  t.after(() => cache1.stop());
  assert.equal((await cache1.refresh()).ok, true);
  assert.equal(cache1.getCachedFirmware().sourceCommit, undefined);

  currentManifest = {
    version: '1.6.2.25',
    sha256,
    appFile: 'stackchan-app.bin',
    sourceCommit: '2ab74d165fc9424c83354a90178cb958b0a7af8a',
    enabledPatches: { dualMicDoa: true, networkAlert: true, cameraStream: true, voiceBargeIn: false },
  };
  const upToDate = await cache1.refresh();
  assert.equal(upToDate.ok, true);
  assert.equal(upToDate.upToDate, true);
  assert.equal(cache1.getCachedFirmware().sourceCommit, '2ab74d165fc9424c83354a90178cb958b0a7af8a');
  assert.equal(cache1.getCachedFirmware().enabledPatches.dualMicDoa, true);

  // Reload from disk in fresh cache instance
  const cache2 = createFirmwareCache({ cacheDir, manifestUrl, fetchImpl, logger: { log() {}, warn() {} } });
  t.after(() => cache2.stop());
  assert.equal(cache2.getCachedFirmware().sourceCommit, '2ab74d165fc9424c83354a90178cb958b0a7af8a');
  assert.deepEqual(cache2.getCachedFirmware().enabledPatches, currentManifest.enabledPatches);
});

test('scripts/eval-doa.mjs parses JSONL turn-trace and JSON snapshots and renders Markdown/JSON reports', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-eval-doa-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const jsonlPath = path.join(tmpDir, 'trace.jsonl');
  const outMdPath = path.join(tmpDir, 'report.md');

  const lines = [
    JSON.stringify(normalizeTurnTraceRecord({
      ts: '2026-12-30T10:01:00Z', deviceId: 'sc-eval', decision: 'doa_mark', groundTruth: 'left',
      doa: { available: true, enabled: true, yaw: -40, updates: 1, deltaUpdates: 1, turnTriggered: true },
      gaze: { arbitrationMode: 'doa_then_visual', visualAttempted: true, visualFound: true, visualYaw: -38, finalYaw: -38, source: 'visual', visualOverrodeDoa: false },
    })),
    JSON.stringify(normalizeTurnTraceRecord({
      ts: '2026-12-30T10:02:00Z', deviceId: 'sc-eval', decision: 'doa_mark', groundTruth: 'center',
      doa: { available: true, enabled: true, yaw: 0, updates: 2, deltaUpdates: 1, turnTriggered: false },
      gaze: { arbitrationMode: 'doa_then_visual', visualAttempted: true, visualFound: true, visualYaw: 2, finalYaw: 0, source: 'doa', visualOverrodeDoa: false },
    })),
    JSON.stringify(normalizeTurnTraceRecord({
      ts: '2026-12-30T10:03:00Z', deviceId: 'sc-eval', decision: 'doa_mark', groundTruth: 'right',
      doa: { available: true, enabled: true, yaw: 42, updates: 3, deltaUpdates: 1, turnTriggered: true },
      gaze: { arbitrationMode: 'doa_then_visual', visualAttempted: true, visualFound: true, visualYaw: 30, finalYaw: 30, source: 'visual', visualOverrodeDoa: true },
    })),
    JSON.stringify(normalizeTurnTraceRecord({
      ts: '2026-12-30T10:04:00Z', deviceId: 'sc-eval', decision: 'replied',
      doa: { available: true, enabled: true, yaw: -30, updates: 4, deltaUpdates: 1, turns: 2, deltaTurns: 1, turnTriggered: true },
      gaze: { arbitrationMode: 'doa_then_visual', visualAttempted: false, visualFound: false, finalYaw: -30, source: 'doa', visualOverrodeDoa: false },
    })),
    JSON.stringify(normalizeTurnTraceRecord({
      ts: '2026-12-30T10:05:00Z', deviceId: 'sc-eval', decision: 'silent',
      doa: { available: true, enabled: true, yaw: 0, updates: 4, deltaUpdates: 0, turns: 2, deltaTurns: 0, turnTriggered: false },
      gaze: { arbitrationMode: 'doa_then_visual', visualAttempted: false, visualFound: false, finalYaw: 0, source: 'state', visualOverrodeDoa: false },
    })),
    '{malformed-json-line',
  ];
  fs.writeFileSync(jsonlPath, `${lines.join('\n')}\n`, 'utf8');

  let outText = '';
  const rc = runEvalDoaCli(['--input', jsonlPath, '--out', outMdPath], {
    stdout: { write: (s) => { outText += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(rc, 0);
  assert.match(outText, /StackChan 双麦 DOA 现场评估报告/);
  assert.match(outText, /100\.0% \(3\/3\)/);
  assert.match(outText, /keep_doa_then_visual/);
  assert.equal(fs.readFileSync(outMdPath, 'utf8'), outText);

  let jsonText = '';
  assert.equal(runEvalDoaCli(['--input', jsonlPath, '--json'], {
    stdout: { write: (s) => { jsonText += s; } },
    stderr: { write: () => {} },
  }), 0);
  const parsedJson = JSON.parse(jsonText);
  assert.equal(parsedJson.summary.groundTruth.directionalAccuracy, 1);
  assert.equal(parsedJson.summary.visualOverrideCount, 1);

  // Also parses GET /control/doa JSON snapshot + metadata
  const snapParsed = parseDoaEvaluationInput(JSON.stringify({
    arbitrationMode: 'doa_only',
    cachedFirmware: { version: '1.6.2.26', sourceCommit: '2ab74d165fc9', enabledPatches: { dualMicDoa: true } },
    recent: [{ deviceId: 'sc-snap', trigger: 'probe', doa: { available: true, enabled: true, yaw: 0, updates: 0 } }],
  }));
  assert.equal(snapParsed.samples.length, 1);
  assert.equal(snapParsed.meta.firmwareVersion, '1.6.2.26');
  assert.equal(snapParsed.meta.dualMicDoaPatch, true);
  assert.match(renderDoaMarkdownReport(snapParsed), /v1\.6\.2\.26.*dualMicDoa=true/);
});

test('loadConfigFromEnv reads STACKCHAN_GAZE_ARBITRATION and GATEWAY_BUNDLE_FILES registers DOA modules', () => {
  assert.equal(loadConfigFromEnv({ STACKCHAN_GAZE_ARBITRATION: 'doa_only' }).gazeArbitration, 'doa_only');
  assert.equal(loadConfigFromEnv({}).gazeArbitration, '');
  assert.equal(GATEWAY_BUNDLE_FILES.includes('src/doaTelemetry.mjs'), true);
  assert.equal(GATEWAY_BUNDLE_FILES.includes('src/doaControl.mjs'), true);
});

test('build-stackchan-firmware.yml writes sourceCommit and enabledPatches into firmware-manifest.json without L3 keywords', (t) => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const wfPath = path.resolve(testDir, '../../../.github/workflows/build-stackchan-firmware.yml');
  const wf = fs.readFileSync(wfPath, 'utf8');

  const stepStart = wf.indexOf('- name: Build & merge ESP32-S3 firmware binaries');
  const stepEnd = wf.indexOf('- name: Upload prebuilt firmware artifacts', stepStart);
  assert.ok(stepStart > 0 && stepEnd > stepStart);
  const stepBody = wf.slice(stepStart, stepEnd);

  assert.match(stepBody, /SOURCE_COMMIT:\s*\$\{\{\s*github\.sha\s*\}\}/);
  assert.match(stepBody, /ENABLE_DUAL_MIC_DOA:\s*\$\{\{\s*github\.event\.inputs\.enable_dual_mic_doa\s*\}\}/);
  assert.match(stepBody, /ENABLE_NETWORK_ALERT:\s*\$\{\{\s*github\.event\.inputs\.enable_network_alert\s*\}\}/);
  assert.match(stepBody, /ENABLE_CAMERA_STREAM:\s*\$\{\{\s*github\.event\.inputs\.enable_camera_stream\s*\}\}/);
  assert.match(stepBody, /ENABLE_WIFI_NO_SLEEP:\s*\$\{\{\s*github\.event\.inputs\.enable_wifi_no_sleep\s*\}\}/);
  assert.equal(stepBody.includes('permissions:'), false);
  assert.equal(stepBody.includes('secrets.'), false);
  assert.equal(stepBody.includes('pull_request_target'), false);

  // Extract and execute the actual Python manifest writer against synthetic firmware bytes
  const pyMatch = stepBody.match(/FW_VERSION="\$FW_VERSION" python3 - <<'PY'\r?\n([\s\S]*?)\r?\n\s*PY/);
  assert.ok(pyMatch, 'workflow must contain the Python firmware-manifest.json writer');
  const pyScript = pyMatch[1].replace(/^          /gm, '');

  const pyBin = spawnSync('python3', ['--version']).status === 0 ? 'python3' : (spawnSync('python', ['--version']).status === 0 ? 'python' : '');
  if (!pyBin) return;

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-wf-manifest-'));
  t.after(() => fs.rmSync(tmpWs, { recursive: true, force: true }));
  const distDir = path.join(tmpWs, 'dist-firmware');
  fs.mkdirSync(distDir, { recursive: true });
  const appBytes = Buffer.concat([Buffer.from([0xe9]), Buffer.alloc(63, 9)]);
  fs.writeFileSync(path.join(distDir, 'stackchan-app.bin'), appBytes);
  fs.writeFileSync(path.join(distDir, 'upstream-sha.txt'), 'fedcba9876543210fedcba9876543210fedcba98\n', 'utf8');

  // 1. Default push event (empty workflow_dispatch inputs) -> dualMicDoa=true, voiceBargeIn=false, wifiNoSleep=true
  const runDefault = spawnSync(pyBin, ['-c', pyScript], {
    env: {
      ...process.env,
      GITHUB_WORKSPACE: tmpWs,
      FW_VERSION: '1.6.2.26',
      SOURCE_COMMIT: '9ed8cb2dc9bada374603d9c49cdb6e9dbebe859b',
      ENABLE_DUAL_MIC_DOA: '',
      ENABLE_VOICE_BARGE_IN: '',
      ENABLE_WIFI_NO_SLEEP: '',
    },
    encoding: 'utf8',
  });
  assert.equal(runDefault.status, 0, runDefault.stderr);
  const manifestDefault = JSON.parse(fs.readFileSync(path.join(distDir, 'firmware-manifest.json'), 'utf8'));
  assert.equal(manifestDefault.sourceCommit, '9ed8cb2dc9bada374603d9c49cdb6e9dbebe859b');
  assert.equal(manifestDefault.enabledPatches.dualMicDoa, true);
  assert.equal(manifestDefault.enabledPatches.networkAlert, true);
  assert.equal(manifestDefault.enabledPatches.cameraStream, true);
  assert.equal(manifestDefault.enabledPatches.wsReconnect, true);
  assert.equal(manifestDefault.enabledPatches.wifiNoSleep, true);
  assert.equal(manifestDefault.enabledPatches.wifiBadge, true);
  assert.equal(manifestDefault.enabledPatches.voiceBargeIn, false);
  const roundTripped = sanitizeFirmwareManifest(manifestDefault, 'https://example.test/firmware-manifest.json');
  assert.equal(roundTripped.sourceCommit, manifestDefault.sourceCommit);
  assert.deepEqual(roundTripped.enabledPatches, manifestDefault.enabledPatches);

  // 2. Explicit workflow_dispatch overrides -> false/true preserved accurately
  const runOverride = spawnSync(pyBin, ['-c', pyScript], {
    env: {
      ...process.env,
      GITHUB_WORKSPACE: tmpWs,
      FW_VERSION: '1.6.2.27',
      SOURCE_COMMIT: '2ab74d165fc9424c83354a90178cb958b0a7af8a',
      ENABLE_DUAL_MIC_DOA: 'false',
      ENABLE_VOICE_BARGE_IN: 'true',
      ENABLE_WIFI_NO_SLEEP: 'false',
      ENABLE_WIFI_BADGE: 'false',
    },
    encoding: 'utf8',
  });
  assert.equal(runOverride.status, 0, runOverride.stderr);
  const manifestOverride = JSON.parse(fs.readFileSync(path.join(distDir, 'firmware-manifest.json'), 'utf8'));
  assert.equal(manifestOverride.enabledPatches.dualMicDoa, false);
  assert.equal(manifestOverride.enabledPatches.voiceBargeIn, true);
  assert.equal(manifestOverride.enabledPatches.wifiNoSleep, false);
  assert.equal(manifestOverride.enabledPatches.wifiBadge, false);
});

test('P1 #1 & #2 regression: doa_then_visual sends pitch-only listening posture, syncs live DOA yaw before visual estimation, and preserves visual/manual finalHead across post-reply idle', async (t) => {
  const moves = [];
  let frameMode = 'centered';
  let liveDoa = { active: true, turned: true, yaw: 30 };

  const gaze = createSpeakerGazeController({
    moveHead: (cmd) => moves.push(cmd),
    setCameraStream: () => ({ ok: true, deviceCount: 1 }),
    isCameraStreaming: () => false,
    waitForFrame: async () => [{ data: Buffer.from([0xff, 0xd8, 0xff]) }],
    decodeJpeg: async () => (frameMode === 'centered'
      ? makeRgbFrame(64, 48, [{ x: 0.42, y: 0.34, w: 0.18, h: 0.2 }])
      : makeRgbFrame(64, 48, [{ x: 0.76, y: 0.18, w: 0.2, h: 0.22 }])),
    isDeviceDoaActive: () => true,
    syncDoaStatus: async () => liveDoa,
    arbitrationMode: 'doa_then_visual',
    doaVisualMinDeltaDeg: 6,
    scanCooldownMs: 0,
    logger: { warn() {} },
  });
  const dev = { id: 'sc-live-arb', mcpSupported: true, conn: { readyState: 'open' } };

  // Turn 1: DOA active -> listening sends pitch-only (yaw omitted -> firmware -9999, no stale yaw / no 1500ms DOA pause)
  gaze.setTarget(dev.id, { yaw: -35, pitch: 22 }); // simulate stale yaw from prior turn
  gaze.applyStatePosture(dev, 'idle'); // relaxes to yaw=0, pitch=8
  moves.length = 0;
  gaze.beginTurn(dev.id);
  assert.equal(gaze.applyStatePosture(dev, 'listening'), true);
  assert.equal('yaw' in moves.at(-1), false, 'DOA-active listening posture must omit yaw (pitch-only)');
  assert.equal(moves.at(-1).pitch, 22);

  // Visual scan syncs live DOA yaw (+30°); centered face stays in deadband -> no moveHead, source='doa'
  moves.length = 0;
  frameMode = 'centered';
  liveDoa = { active: true, turned: true, yaw: 30 };
  const centeredRes = await gaze.trackSpeakerVisually(dev);
  assert.equal(centeredRes.ok, true);
  assert.equal(centeredRes.reason, 'within_doa_deadband');
  assert.equal(centeredRes.yaw, 30);
  assert.equal(moves.length, 0);
  assert.equal(gaze.getTarget(dev.id).visualOverrideCount, 0);

  // Turn 2: Off-center face overrides live DOA (+30° -> >+36°), THEN post-reply idle runs BEFORE getTurnSnapshot
  gaze.beginTurn(dev.id);
  gaze.applyStatePosture(dev, 'listening');
  moves.length = 0;
  frameMode = 'right_far';
  liveDoa = { active: true, turned: true, yaw: 30 };
  const overrideRes = await gaze.trackSpeakerVisually(dev);
  assert.equal(overrideRes.ok, true);
  assert.equal(overrideRes.visualOverrodeDoa, true);
  assert.equal(overrideRes.source, 'visual');
  assert.ok(overrideRes.yaw >= 36);
  assert.equal(gaze.getTarget(dev.id).visualOverrideCount, 1);

  // Post-reply idle resets live lastSource='state', but turn snapshot MUST preserve visual source & yaw!
  gaze.applyStatePosture(dev, 'idle');
  assert.equal(gaze.getTarget(dev.id).lastSource, 'state');
  const snapAfterIdle = gaze.getTurnSnapshot(dev.id);
  assert.equal(snapAfterIdle.finalHead.source, 'visual');
  assert.equal(snapAfterIdle.finalHead.yaw, overrideRes.yaw);
  assert.equal(snapAfterIdle.finalHead.visualOverrodeDoa, true);

  // Turn 3: DOA did NOT turn after idle (speaker at 0°); camera base yaw must align to physical 0°, not stale Turn-2 yaw!
  gaze.beginTurn(dev.id);
  gaze.applyStatePosture(dev, 'listening');
  moves.length = 0;
  frameMode = 'centered';
  liveDoa = { active: true, turned: false, yaw: 30 };
  const centerZeroRes = await gaze.trackSpeakerVisually(dev);
  assert.equal(centerZeroRes.ok, true);
  assert.ok(Math.abs(centerZeroRes.yaw) <= 3, `expected physical 0° base yaw after idle, got ${centerZeroRes.yaw}`);

  // Layer-1 manual nudge followed by post-speech idle -> turn snapshot MUST preserve source='manual' and NOT be clobbered by async DOA probe!
  const store = createDoaTelemetryStore();
  const trace = createTurnTraceStore();
  gaze.beginTurn(dev.id);
  gaze.nudgeTarget(dev.id, { deltaYaw: -20 });
  const manualYaw = gaze.getTarget(dev.id).yaw;
  gaze.applyStatePosture(dev, 'idle');
  store.recordTurnTraceAsync({
    device: dev,
    turnTrace: trace,
    baseRecord: { deviceId: dev.id, decision: 'layer1_cmd', listenState: 'active' },
    speakerGaze: gaze,
    hardwareCtrl: {
      getDoaStatus: async () => ({ ok: true, available: true, enabled: true, invert: false, cooldownMs: 2000, yaw: 35, lag: 1.5, ildDb: -3, ncc: 0.8, mic1Rms: 800, mic2Rms: 600, updates: 9, turns: 4 }),
    },
  });
  await store.flush();
  const latestTrace = trace.getRecent(1)[0];
  assert.equal(latestTrace.gaze.source, 'manual');
  assert.equal(latestTrace.gaze.finalYaw, manualYaw);
  assert.equal(gaze.getTarget(dev.id).lastSource, 'state', 'late async DOA probe must not overwrite live pose after manual turn');

  // Peek read-only live DOA sync must NOT consume turn-end deltaUpdates / deltaTurns
  const peekStore = createDoaTelemetryStore();
  let fwUpdates = 2;
  let fwTurns = 1;
  const mockHw = {
    getDoaStatus: async () => ({ ok: true, available: true, enabled: true, invert: false, cooldownMs: 2000, yaw: -32, lag: -1.8, ildDb: 3.1, ncc: 0.78, mic1Rms: 900, mic2Rms: 620, updates: fwUpdates, turns: fwTurns }),
  };
  await peekStore.probeDeviceOnHello(dev, { hardwareCtrl: mockHw, speakerGaze: gaze });
  fwUpdates = 4;
  fwTurns = 2;
  const peeked = await peekStore.peekTurnDoaForGaze(dev, { hardwareCtrl: mockHw });
  assert.equal(peeked.active, true);
  assert.equal(peeked.turned, true);
  assert.equal(peeked.yaw, -32);
  assert.equal(peeked.deltaTurns, 1);
  // Turn-end record STILL observes full deltaUpdates=2 and deltaTurns=1!
  const endTrace = createTurnTraceStore();
  peekStore.recordTurnTraceAsync({
    device: dev, turnTrace: endTrace, baseRecord: { deviceId: dev.id, decision: 'replied', listenState: 'active' },
    speakerGaze: gaze, hardwareCtrl: mockHw,
  });
  await peekStore.flush();
  assert.equal(endTrace.getRecent(1)[0].doa.deltaUpdates, 2);
  assert.equal(endTrace.getRecent(1)[0].doa.deltaTurns, 1);
  assert.equal(endTrace.getRecent(1)[0].doa.turnTriggered, true);
});

test('P1 #3 regression: tv_noise/family_chat marks with stale non-zero yaw and deltaUpdates=0 are NOT counted as false triggers, and visualOverrideRate never exceeds 1', () => {
  const summary = summarizeDoaSamples([
    {
      trigger: 'mark', groundTruth: 'left', turnDecision: 'doa_mark',
      doa: { available: true, enabled: true, yaw: -38, updates: 5, deltaUpdates: 2, turns: 2, deltaTurns: 1, turnTriggered: true },
      visual: { attempted: true, found: true, yaw: -35, latencyMs: 100 },
      finalHead: { yaw: -35, source: 'doa', visualOverrodeDoa: false },
    },
    {
      trigger: 'mark', groundTruth: 'center', turnDecision: 'doa_mark',
      doa: { available: true, enabled: true, yaw: 0, updates: 6, deltaUpdates: 1, turns: 2, deltaTurns: 0, turnTriggered: false },
      visual: { attempted: true, found: true, yaw: 2, latencyMs: 100 },
      finalHead: { yaw: 0, source: 'doa', visualOverrodeDoa: false },
    },
    {
      trigger: 'mark', groundTruth: 'right', turnDecision: 'doa_mark',
      doa: { available: true, enabled: true, yaw: 36, updates: 8, deltaUpdates: 2, turns: 3, deltaTurns: 1, turnTriggered: true },
      visual: { attempted: true, found: true, yaw: 34, latencyMs: 100 },
      finalHead: { yaw: 34, source: 'doa', visualOverrodeDoa: false },
    },
    // Stale firmware yaw=-38 retained when TV noise & family chat were properly ignored (deltaUpdates=0, turnTriggered=false)
    {
      trigger: 'mark', groundTruth: 'tv_noise', turnDecision: 'doa_mark',
      doa: { available: true, enabled: true, yaw: -38, updates: 8, deltaUpdates: 0, turns: 3, deltaTurns: 0, turnTriggered: false },
      visual: { attempted: false, found: false, yaw: null },
      finalHead: { yaw: 0, source: 'state', visualOverrodeDoa: false },
    },
    {
      trigger: 'mark', groundTruth: 'family_chat', turnDecision: 'doa_mark',
      doa: { available: true, enabled: true, yaw: 36, updates: 8, deltaUpdates: 0, turns: 3, deltaTurns: 0, turnTriggered: false },
      visual: { attempted: false, found: false, yaw: null },
      finalHead: { yaw: 0, source: 'state', visualOverrodeDoa: false },
    },
    // Turn where turn-end DOA timed out after a visual override -> visualOverrideRate must stay <= 1.0
    {
      trigger: 'turn', turnDecision: 'replied',
      doa: { available: false, reason: 'timeout' },
      visual: { attempted: true, found: true, yaw: 25, latencyMs: 90 },
      finalHead: { yaw: 25, source: 'visual', visualOverrodeDoa: true },
    },
  ]);

  assert.equal(summary.groundTruth.byLabel.tv_noise.triggered, 0);
  assert.equal(summary.groundTruth.byLabel.family_chat.triggered, 0);
  assert.equal(summary.groundTruth.ambientLabelFalseTriggerRate, 0);
  assert.notEqual(summary.recommendation.verdict, 'prefer_visual');
  assert.equal(summary.visualOverrideCount, 1);
  assert.ok(summary.visualOverrideRate !== null && summary.visualOverrideRate <= 1);
});

test('P1 #4 & boundary regressions: atomic POST /control/doa rollback, fail-closed partial write on timeout, single-line JSONL eval, CLI validation, and prototype-key sanitization', async (t) => {
  // 1. Atomic POST /control/doa: invalid param or missing/unsupported device must NOT mutate arbitrationMode or runtimeArbitrationChanged
  const gw = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-atom-tok',
    controlToken: 'ctrl-atom-tok',
    lanPresenceProbe: false,
    visualGazeTracking: false,
    gazeArbitration: 'doa_then_visual',
    speechProvider: createSpeechProvider({ provider: 'mock' }),
  });
  const addr = await gw.start();
  t.after(() => gw.stop());
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const postDoa = (body) => fetch(`${baseUrl}/control/doa`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ctrl-atom-tok', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const badType = await postDoa({ arbitrationMode: 'visual_only', enabled: 'not-bool' });
  assert.equal(badType.status, 400);
  assert.equal(gw.getStatus().doa.arbitrationMode, 'doa_then_visual');

  const noDev = await postDoa({ arbitrationMode: 'visual_only', enabled: false });
  assert.equal(noDev.status, 400);
  assert.equal(gw.getStatus().doa.arbitrationMode, 'doa_then_visual');

  // Disconnected mark must fail cleanly with 400 instead of writing fake disconnected mark
  const badMark = await postDoa({ action: 'mark', groundTruth: 'left', deviceId: 'missing-dev' });
  assert.equal(badMark.status, 400);

  // Unknown deviceId query must return empty devices array (no phantom entry)
  const unknownGet = await (await fetch(`${baseUrl}/control/doa?deviceId=ghost-device`, {
    headers: { Authorization: 'Bearer ctrl-atom-tok' },
  })).json();
  assert.equal(unknownGet.ok, true);
  assert.deepEqual(unknownGet.devices, []);

  // Legacy device without set_doa_tracking + combined arbitrationMode + enabled -> 400 AND arbitrationMode unchanged
  const legacyDev = await connectMockDevice({ port: addr.port, token: 'dev-atom-tok', deviceId: 'sc-legacy-atom' });
  t.after(() => legacyDev.close());
  legacyDev.onJson((msg) => {
    if (msg.type === 'mcp' && msg.payload?.method === 'tools/list') {
      legacyDev.sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id: msg.payload.id, result: { tools: [{ name: 'self.robot.set_head_angles' }] } } });
    }
  });
  legacyDev.sendJson({ type: 'hello', version: 2, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000 } });
  await legacyDev.waitForJson((m) => m.type === 'hello');
  await new Promise((r) => setTimeout(r, 40));

  const legacyCombined = await postDoa({ arbitrationMode: 'visual_only', enabled: false });
  assert.equal(legacyCombined.status, 400);
  assert.equal(gw.getStatus().doa.arbitrationMode, 'doa_then_visual');

  // 2. Partial setDoaTracking must fail closed when get_doa_status times out without verified fallbackConfig
  const hwDevices = new Map();
  const hw = createHardwareController({ devices: hwDevices, logger: { debug() {}, warn() {} } });
  const silentDev = {
    id: 'dev-timeout',
    mcpSupported: true,
    mcpTools: new Set(['self.robot.get_doa_status', 'self.robot.set_doa_tracking']),
    conn: { readyState: 'open', sendJson: () => {} },
  };
  hwDevices.set(silentDev.id, silentDev);
  const partialTimeout = await hw.setDoaTracking(silentDev, { invert: true, timeoutMs: 25 });
  assert.equal(partialTimeout.ok, false);
  assert.equal(partialTimeout.reason, 'timeout');

  // 3. eval-doa.mjs parses single-line JSONL record & rejects bad CLI flags cleanly
  const singleLine = JSON.stringify(normalizeTurnTraceRecord({
    ts: '2026-12-30T11:00:00Z', deviceId: 'sc-one', decision: 'replied',
    doa: { available: true, enabled: true, yaw: -25, updates: 2, deltaUpdates: 1, turns: 1, deltaTurns: 1, turnTriggered: true },
    gaze: { arbitrationMode: 'doa_then_visual', visualAttempted: false, visualFound: false, finalYaw: -25, source: 'doa', visualOverrodeDoa: false },
  }));
  const parsedSingle = parseDoaEvaluationInput(singleLine);
  assert.equal(parsedSingle.samples.length, 1);
  assert.equal(parsedSingle.samples[0].doa.yaw, -25);

  let errOut = '';
  assert.equal(runEvalDoaCli(['--input'], { stdout: { write() {} }, stderr: { write: (s) => { errOut += s; } } }), 1);
  assert.match(errOut, /requires a value/);
  errOut = '';
  assert.equal(runEvalDoaCli(['--bogus'], { stdout: { write() {} }, stderr: { write: (s) => { errOut += s; } } }), 1);
  assert.match(errOut, /Unknown option/);

  // 4. firmwareCache strips prototype-pollution keys from enabledPatches
  const cleanManifest = sanitizeFirmwareManifest({
    version: '1.6.2.28',
    sha256: 'b'.repeat(64),
    appFile: 'stackchan-app.bin',
    enabledPatches: { dualMicDoa: true, constructor: true, toString: false, prototype: true },
  }, 'https://fw.example.test/firmware-manifest.json');
  assert.deepEqual(cleanManifest.enabledPatches, { dualMicDoa: true });
});
