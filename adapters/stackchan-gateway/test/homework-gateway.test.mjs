import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createStackChanGateway } from '../src/gateway.mjs';
import { HOMEWORK_SOCRATIC_PROMPT_HINT } from '../src/homeworkBridge.mjs';
import { createGatewayHomeworkIntegration } from '../src/homeworkWiring.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { createHttpControlClient, createStackChanMcpServer, MCP_TOOLS } from '../src/mcpServer.mjs';
import { parseLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { GATEWAY_BUNDLE_FILES, buildGatewayBundle } from '../scripts/build-release.mjs';

function connectWs(port, reqPath = '/ws?deviceId=hw-dev') {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const messages = [];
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
          const parsed = JSON.parse(payload.toString('utf8'));
          messages.push(parsed);
          emitter.emit('json', parsed);
        }
      }
    };

    socket.on('connect', () => {
      socket.write([
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        '', '',
      ].join('\r\n'));
    });

    socket.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        upgraded = true;
        buf = buf.subarray(end + 4);
        resolve({
          messages,
          clear() { messages.length = 0; },
          sendJson(obj) { socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true })); },
          waitForJson(pred, timeoutMs = 5000) {
            const hit = messages.find(pred);
            if (hit) return Promise.resolve(hit);
            return new Promise((res, rej) => {
              const t = setTimeout(() => { emitter.off('json', onMsg); rej(new Error('WS wait timeout')); }, timeoutMs);
              const onMsg = (m) => { if (pred(m)) { clearTimeout(t); emitter.off('json', onMsg); res(m); } };
              emitter.on('json', onMsg);
            });
          },
          close() { socket.destroy(); },
        });
      }
      parseFrames();
    });
    socket.on('error', reject);
  });
}

test('parseLayer1VoiceCommand handles homework commands without false-triggering when inactive', () => {
  assert.deepEqual(parseLayer1VoiceCommand('开始写作业'), { matched: true, command: 'homework', type: 'homework', action: 'start' });
  assert.deepEqual(parseLayer1VoiceCommand('开始写作业20分钟'), { matched: true, command: 'homework', type: 'homework', action: 'start', focusMinutes: 20 });
  assert.deepEqual(parseLayer1VoiceCommand('陪我写作业十五分钟'), { matched: true, command: 'homework', type: 'homework', action: 'start', focusMinutes: 15 });
  assert.equal(parseLayer1VoiceCommand('休息一下', { homeworkActive: false }).matched, false);
  assert.equal(parseLayer1VoiceCommand('写完了', { homeworkActive: false }).matched, false);
  assert.equal(parseLayer1VoiceCommand('还有多久', { homeworkActive: false }).matched, false);
  assert.deepEqual(parseLayer1VoiceCommand('休息一下', { homeworkActive: true }), { matched: true, command: 'homework', type: 'homework', action: 'break' });
  assert.deepEqual(parseLayer1VoiceCommand('继续写作业', { homeworkActive: true }), { matched: true, command: 'homework', type: 'homework', action: 'resume' });
  assert.deepEqual(parseLayer1VoiceCommand('还有多久', { homeworkActive: true }), { matched: true, command: 'homework', type: 'homework', action: 'status' });
  assert.deepEqual(parseLayer1VoiceCommand('写完了', { homeworkActive: true }), { matched: true, command: 'homework', type: 'homework', action: 'stop' });
});

test('gateway end-to-end: homework voice lifecycle, Socratic Q&A prompt hint, /stage WS controls, HTTP & MCP, and parent summary', { timeout: 12_000 }, async (t) => {
  const sentTurns = [];
  const postedSummaries = [];
  const summaryPosted = Promise.withResolvers();
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

  const mockPostureDetector = {
    available: true,
    backend: 'onnxruntime-movenet',
    reason: 'ok',
    async analyzeFrame() {
      return {
        ok: true,
        status: 'focused',
        needsVlmVerify: false,
        confidence: 0.92,
        metrics: { present: true, headY: 0.35, shoulderY: 0.55, headToShoulderDrop: 0.2, shoulderWidth: 0.3, headTiltDeg: 2, wristsNearFace: false },
        latencyMs: 5,
        backend: 'onnxruntime-movenet',
      };
    },
    async close() {},
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_hw_1',
    onnxPosture: true,
    postureDetector: mockPostureDetector,
    captureHomeworkFrame: async () => fakeJpeg,
    postHomeworkSummary: async (summary) => { postedSummaries.push(summary); summaryPosted.resolve(); },
    homework: { calibrationDelayMs: 20, calibrationFrames: 1, localCheckIntervalMs: 60_000, tickIntervalMs: 100 },
    hubClient: {
      async sendTurn(sessionId, opts) {
        sentTurns.push({ sessionId, ...opts });
        return { turnId: `t_hw_${sentTurns.length}` };
      },
      async subscribeTurnDeltas() {
        return { close() {}, isConnected: () => false, getWakeSeq: () => 0, onWake: () => () => {} };
      },
      async waitForTurnReply() {
        return { status: 'completed', content: '你先想想看，3乘以4等于多少呀？', message: { effectiveModel: 'deepseek-flash' } };
      },
    },
    speechProvider: {
      configured: true,
      getProvider: () => 'mock',
      getAsrProvider: () => 'mock',
      getTtsProvider: () => 'mock',
      getLastAsrProvider: () => 'mock',
      getLastTtsProvider: () => 'mock',
      getVoice: () => 'mock',
      async synthesize() { return { audio: Buffer.from('OggS'), provider: 'mock' }; },
    },
    audioCodec: {
      async decodeOpusToPcm16(c) { return Buffer.concat(c); },
      async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x01])]; },
    },
    lanPresenceProbe: false,
    streamingAsr: false,
    downlinkPacing: false,
    thinkingCue: false,
    toolCue: false,
    audioFrontendConfig: { denoiseEnabled: false, sileroVadEnabled: false },
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });

  const addr = await gateway.start();
  t.after(async () => { await gateway.stop(); });

  const dev = await connectWs(addr.port, '/ws?deviceId=hw-robot');
  const stageWs = await connectWs(addr.port, '/stage/ws');
  t.after(() => { dev.close(); stageWs.close(); });

  dev.sendJson({ type: 'hello', version: 2, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');
  await stageWs.waitForJson((m) => m.type === 'stage.state');

  // 1. Voice command starts Homework Companion mode (20 min) and switches /stage to homework view
  dev.clear();
  dev.sendJson({ type: 'listen', state: 'stop', text: '开始写作业20分钟' });
  const startSpeech = await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start');
  assert.ok(startSpeech.text.includes('开始写作业'));
  await stageWs.waitForJson((m) => m.type === 'stage.homework' && m.homework?.phase === 'focus');

  const st1 = gateway.getHomeworkState();
  assert.equal(st1.active, true);
  assert.equal(st1.phase, 'focus');
  assert.equal(st1.focusMinutes, 20);
  assert.equal(st1.detectionMode, 'local_onnx');
  assert.equal(st1.calibrated, true);
  assert.equal(gateway.getStageState().kind, 'homework');

  // 2. Child asks a homework question -> Socratic hint injected + question recorded + /stage remains in homework view
  dev.clear();
  dev.sendJson({ type: 'listen', state: 'stop', text: '三乘以四怎么算' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(sentTurns.length, 1);
  assert.ok(sentTurns[0].prompt.includes(HOMEWORK_SOCRATIC_PROMPT_HINT));
  assert.equal(gateway.getHomeworkState().questionsCount, 1);
  assert.equal(gateway.getStageState().kind, 'homework');

  // 3. /stage WS button pauses & resumes homework mode cleanly
  stageWs.clear();
  stageWs.sendJson({ type: 'stage.homework_control', action: 'pause' });
  await stageWs.waitForJson((m) => m.type === 'stage.homework' && m.homework?.phase === 'paused');
  assert.equal(gateway.getHomeworkState().phase, 'paused');

  stageWs.clear();
  stageWs.sendJson({ type: 'stage.homework_control', action: 'resume' });
  await stageWs.waitForJson((m) => m.type === 'stage.homework' && m.homework?.phase === 'focus');
  assert.equal(gateway.getHomeworkState().phase, 'focus');

  // 4. HTTP control + MCP tools read status and stop cleanly
  const httpStatus = await (await fetch(`http://127.0.0.1:${addr.port}/control/homework`)).json();
  assert.equal(httpStatus.ok, true);
  assert.equal(httpStatus.phase, 'focus');

  const mcpNames = MCP_TOOLS.map((tool) => tool.name);
  assert.ok(mcpNames.includes('robot.homework_start'));
  assert.ok(mcpNames.includes('robot.homework_status'));
  assert.ok(mcpNames.includes('robot.homework_control'));

  const input = new PassThrough();
  const output = new PassThrough();
  const client = createHttpControlClient({ baseUrl: `http://127.0.0.1:${addr.port}` });
  const mcp = createStackChanMcpServer({ client, input, output });
  mcp.start();
  t.after(() => mcp.stop());

  const mcpReply = new Promise((resolve) => {
    output.once('data', (chunk) => resolve(JSON.parse(chunk.toString('utf8').trim())));
  });
  await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'robot.homework_status', arguments: {} } }));
  const rpcOut = await mcpReply;
  const parsedStatus = JSON.parse(rpcOut.result.content[0].text);
  assert.equal(parsedStatus.active, true);
  assert.equal(parsedStatus.focusMinutes, 20);

  // 5. Voice "写完了" stops mode, resets /stage to idle, and posts plain-text parent summary with recorded question
  dev.sendJson({ type: 'listen', state: 'stop', text: '写完了' });
  await summaryPosted.promise;
  assert.equal(gateway.getHomeworkState().active, false);
  assert.equal(gateway.getStageState().kind, 'idle');
  assert.equal(postedSummaries.length, 1);
  assert.ok(postedSummaries[0].includes('三乘以四怎么算'));
  assert.ok(postedSummaries[0].includes('本地 ONNX'));
});

test('buildGatewayBundle registers all Homework Companion runtime modules', () => {
  for (const rel of ['src/onnxPosture.mjs', 'src/homeworkBridge.mjs', 'src/homeworkWiring.mjs', 'src/stageHomeworkFragment.mjs', 'src/hubPubSub.mjs']) {
    assert.ok(GATEWAY_BUNDLE_FILES.includes(rel), `Missing ${rel} in GATEWAY_BUNDLE_FILES`);
  }
  const bundle = buildGatewayBundle();
  assert.ok(bundle.buffer.length > 0);
  assert.ok(bundle.bytes > 0);
  assert.ok(bundle.sha256);
});

test('Homework Mode silently captures fresh calibration frames, preserves LEDs and leaves the public camera unchanged', async (t) => {
  const sentTurns = [];
  const uploadedAttachments = [];
  let postureChecks = 0;
  let captureRequests = 0;
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const publicJpeg = Buffer.from([0xff, 0xd8, 0xff, 0x01, 0xff, 0xd9]);

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_chief_hw',
    autoGaze: true,
    visualGazeTracking: true,
    onnxPosture: true,
    postureDetector: {
      available: true,
      backend: 'onnxruntime-movenet',
      reason: 'ok',
      async analyzeFrame() {
        return {
          ok: true,
          status: 'distracted_suspect',
          needsVlmVerify: true,
          confidence: 0.9,
          metrics: { present: true, headY: 0.35, shoulderY: 0.55, headToShoulderDrop: 0.2, shoulderWidth: 0.3, headTiltDeg: 2, wristsNearFace: true },
          latencyMs: 5,
          backend: 'onnxruntime-movenet',
        };
      },
      async close() {},
    },
    homework: { calibrationDelayMs: 20, calibrationFrames: 2, localCheckIntervalMs: 40, vlmCheckIntervalMs: 10, tickIntervalMs: 60_000 },
    hubClient: {
      async analyzeVision() {
        postureChecks += 1;
        return { ok: true, parsedJson: { status: 'focused', reason: 'reading' } };
      },
      async uploadAttachment(sessionId, att) {
        uploadedAttachments.push({ sessionId, filename: att.filename });
        return { attachmentId: `att_${uploadedAttachments.length}` };
      },
      async sendTurn(sessionId, opts) {
        sentTurns.push({ sessionId, ...opts });
        return { turnId: `t_chief_${sentTurns.length}` };
      },
      async subscribeTurnDeltas() {
        return { close() {}, isConnected: () => false, getWakeSeq: () => 0, onWake: () => () => {} };
      },
      async waitForTurnReply() {
        return { status: 'completed', content: '{"status":"focused","reason":"reading"}', message: { effectiveModel: 'chief-model' } };
      },
    },
    speechProvider: {
      configured: true,
      getProvider: () => 'mock',
      getAsrProvider: () => 'mock',
      getTtsProvider: () => 'mock',
      getLastAsrProvider: () => 'mock',
      getLastTtsProvider: () => 'mock',
      getVoice: () => 'mock',
      async synthesize() { return { audio: Buffer.from('OggS'), provider: 'mock' }; },
    },
    audioCodec: {
      async decodeOpusToPcm16(c) { return Buffer.concat(c); },
      async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x01])]; },
    },
    lanPresenceProbe: false,
    streamingAsr: false,
    downlinkPacing: false,
    thinkingCue: false,
    toolCue: false,
    audioFrontendConfig: { denoiseEnabled: false, sileroVadEnabled: false },
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });

  const addr = await gateway.start();
  t.after(async () => { await gateway.stop(); });

  const dev = await connectWs(addr.port, '/ws?deviceId=hw-mcp-robot');
  t.after(() => dev.close());

  dev.sendJson({ type: 'hello', version: 2, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');
  const cameraTools = await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'tools/list');
  dev.sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id: cameraTools.payload.id, result: { tools: [{ name: 'self.camera.set_stream' }] } } });

  // A recent public frame may be reused by the monitor, but never by calibration.
  await fetch(`http://127.0.0.1:${addr.port}/vision/explain`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', 'device-id': 'hw-mcp-robot' },
    body: publicJpeg,
  });

  // Also respond to the old shutter command so the regression fails on the command, not a timeout.
  const respondToPhotos = setInterval(() => {
    const reqs = dev.messages.filter((m) => m.payload?.method === 'tools/call'
      && (m.payload.params.name === 'self.camera.take_photo' || (m.payload.params.name === 'self.camera.set_stream' && m.payload.params.arguments.enabled)));
    while (captureRequests < reqs.length) {
      const stream = reqs[captureRequests++].payload.params.name === 'self.camera.set_stream';
      void fetch(`http://127.0.0.1:${addr.port}/vision/explain`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg', 'device-id': 'hw-mcp-robot', ...(stream ? { 'X-Stream-Frame': '1' } : {}) },
        body: fakeJpeg,
      });
    }
  }, 5);
  t.after(() => clearInterval(respondToPhotos));

  dev.clear();
  await gateway.startHomework({ focusMinutes: 20, breakMinutes: 5 });

  const calibrationCaptures = captureRequests;
  assert.equal(calibrationCaptures, 2, '2-frame calibration must bypass the recent cache and acquire 2 silent frames');
  // Wait for opening speech and a local-to-VLM escalation check.
  await new Promise((r) => setTimeout(r, 120));
  const mcpCallsAfterStart = dev.messages.filter((m) => m.type === 'mcp' && m.payload?.method === 'tools/call');
  assert.equal(mcpCallsAfterStart.some((m) => m.payload.params.name === 'self.camera.take_photo'), false, 'calibration must not trigger the shutter');
  assert.deepEqual(mcpCallsAfterStart.filter((m) => m.payload.params.name === 'self.camera.set_stream').map((m) => m.payload.params.arguments.enabled),
    [true, false, true, false], '2-frame calibration must bypass cache and release each stream');
  assert.ok(postureChecks > 0, 'local escalation must use stateless vision');
  assert.equal(uploadedAttachments.length, 0);
  assert.equal(sentTurns.length, 0);
  assert.equal(gateway.getStatus().visionStats.count, 1, 'only the ordinary camera frame is available to chat and Stage');
  assert.equal(mcpCallsAfterStart.some((m) => m.payload.params.name === 'self.robot.set_head_angles'), false, 'startHomework must emit ZERO set_head_angles');
  const ledsAfterStart = mcpCallsAfterStart.filter((m) => m.payload.params.name === 'self.robot.set_led_color').map((m) => m.payload.params.arguments);
  assert.deepEqual(ledsAfterStart.at(-1), { red: 0, green: 96, blue: 56 }, 'focus LED must NOT be extinguished to {0,0,0} after opening cue');

  // Trigger break announcement -> preserves break LED (0,120,96), never turns off LED or moves servos
  dev.clear();
  await gateway.controlHomework({ action: 'break' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  const breakMcp = dev.messages.filter((m) => m.type === 'mcp' && m.payload?.method === 'tools/call');
  assert.equal(breakMcp.some((m) => m.payload.params.name === 'self.robot.set_head_angles'), false, 'break cue must emit ZERO set_head_angles');
  const breakLeds = breakMcp.filter((m) => m.payload.params.name === 'self.robot.set_led_color').map((m) => m.payload.params.arguments);
  assert.deepEqual(breakLeds.at(-1), { red: 0, green: 120, blue: 96 }, 'break LED must remain lit after break announcement');

  // Resume back to focus and trigger child Q&A listen:start -> zero set_head_angles & zero visual gaze tracking
  dev.clear();
  await gateway.controlHomework({ action: 'resume', speakAnnouncement: false });
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  dev.sendJson({ type: 'listen', state: 'stop', text: '这道题怎么算' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  const qaMcp = dev.messages.filter((m) => m.type === 'mcp' && m.payload?.method === 'tools/call');
  assert.equal(qaMcp.some((m) => m.payload.params.name === 'self.robot.set_head_angles'), false, 'Q&A during Homework Mode must emit ZERO set_head_angles');

  // Trigger stop -> posts parent summary via default hubClient.sendTurn WITHOUT hardcoded reasoningEffort:'none'
  sentTurns.length = 0;
  await gateway.stopHomework({ speakGoodbye: false });
  assert.equal(sentTurns.length, 1);
  assert.equal('reasoningEffort' in sentTurns[0], false, 'postParentSummary must NOT hardcode reasoningEffort:none when binding leaves it unset');
});

test('hubClient.analyzeVision posts base64 JSON to /api/capabilities/vision/analyze and handles 200, 503, 429, non-JSON, and validation', async () => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
  const calls = [];
  let nextResp = {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        ok: true,
        text: '{"status":"focused","reason":"writing neatly"}',
        parsedJson: { status: 'focused', reason: 'writing neatly' },
        provider: 'volcengine',
        model: 'doubao-vision-pro',
        latencyMs: 312,
      });
    },
  };

  const client = createHubClient({
    hubUrl: 'https://hub.example.test/',
    authHeader: 'Bearer tok_vis',
    cookie: 'wah=vis',
    hostToken: 'ht_vis',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: JSON.parse(init.body), signal: init.signal });
      return nextResp;
    },
  });

  // 1. Happy path
  const okRes = await client.analyzeVision({
    imageBuffer: fakeJpeg,
    mimeType: 'image/jpeg',
    prompt: '判断写作业状态',
    responseFormat: 'json',
    featureTag: 'homework_posture',
    maxTokens: 160,
    timeoutMs: 12_000,
  });
  assert.deepEqual(okRes, {
    ok: true,
    text: '{"status":"focused","reason":"writing neatly"}',
    parsedJson: { status: 'focused', reason: 'writing neatly' },
    provider: 'volcengine',
    model: 'doubao-vision-pro',
    latencyMs: 312,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://hub.example.test/api/capabilities/vision/analyze');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.equal(calls[0].headers.Accept, 'application/json');
  assert.equal(calls[0].headers.Authorization, 'Bearer tok_vis');
  assert.equal(calls[0].headers.Cookie, 'wah=vis');
  assert.equal(calls[0].headers['X-Hub-Host-Token'], 'ht_vis');
  assert.deepEqual(calls[0].body, {
    imageBase64: fakeJpeg.toString('base64'),
    mimeType: 'image/jpeg',
    prompt: '判断写作业状态',
    responseFormat: 'json',
    featureTag: 'homework_posture',
    maxTokens: 160,
  });
  assert.ok(calls[0].signal instanceof AbortSignal);

  // 2. 503 VISION_NOT_CONFIGURED (never throws)
  nextResp = {
    ok: false,
    status: 503,
    async text() {
      return JSON.stringify({ ok: false, code: 'VISION_NOT_CONFIGURED', error: 'Vision model is not configured.' });
    },
  };
  const unconfiguredRes = await client.analyzeVision({ imageBuffer: fakeJpeg, prompt: 'check' });
  assert.deepEqual(unconfiguredRes, {
    ok: false,
    status: 503,
    code: 'VISION_NOT_CONFIGURED',
    error: 'Vision model is not configured.',
  });

  // 3. 429 CAPABILITY_BUDGET_EXCEEDED (never throws)
  nextResp = {
    ok: false,
    status: 429,
    async text() {
      return JSON.stringify({ ok: false, code: 'CAPABILITY_BUDGET_EXCEEDED', error: 'Monthly vision budget exceeded' });
    },
  };
  const budgetRes = await client.analyzeVision({ imageBuffer: fakeJpeg, prompt: 'check' });
  assert.deepEqual(budgetRes, {
    ok: false,
    status: 429,
    code: 'CAPABILITY_BUDGET_EXCEEDED',
    error: 'Monthly vision budget exceeded',
  });

  // 4. Non-JSON 502 error falls back to bounded sanitized text snippet without throwing
  nextResp = {
    ok: false,
    status: 502,
    async text() { return `Bad Gateway\n${'x'.repeat(400)}`; },
  };
  const htmlErrRes = await client.analyzeVision({ imageBuffer: fakeJpeg, prompt: 'check' });
  assert.equal(htmlErrRes.ok, false);
  assert.equal(htmlErrRes.status, 502);
  assert.equal(htmlErrRes.code, '');
  assert.ok(htmlErrRes.error.startsWith('Bad Gateway '));
  assert.ok(htmlErrRes.error.length <= 200);

  // 5. Validation errors (unconfigured, empty buffer, empty prompt) fail cleanly without fetch
  const fetchCountBefore = calls.length;
  const noHub = createHubClient({ hubUrl: '', fetchImpl: () => { throw new Error('should not fetch'); } });
  assert.equal((await noHub.analyzeVision({ imageBuffer: fakeJpeg, prompt: 'check' })).ok, false);
  assert.equal((await client.analyzeVision({ imageBuffer: Buffer.alloc(0), prompt: 'check' })).ok, false);
  assert.equal((await client.analyzeVision({ imageBuffer: fakeJpeg, prompt: '   ' })).ok, false);
  assert.equal(calls.length, fetchCountBefore);

  // 6. Accepts Uint8Array (e.g. from Web/binary adapters) seamlessly
  nextResp = {
    ok: true,
    status: 200,
    async text() { return JSON.stringify({ ok: true, text: 'ok-u8', parsedJson: { status: 'focused' }, provider: 'vision_model', model: 'm', latencyMs: 42 }); },
  };
  const u8Res = await client.analyzeVision({ imageBuffer: new Uint8Array(fakeJpeg), prompt: 'u8 check' });
  assert.equal(u8Res.ok, true);
  assert.equal(u8Res.text, 'ok-u8');

  // 7. Non-JSON 200 HTML page (e.g. SSO login interstitial) MUST fail with VISION_INVALID_RESPONSE
  nextResp = {
    ok: true,
    status: 200,
    async text() { return '<html><body>Sign in</body></html>'; },
  };
  const html200Res = await client.analyzeVision({ imageBuffer: fakeJpeg, prompt: 'check' });
  assert.equal(html200Res.ok, false);
  assert.equal(html200Res.status, 200);
  assert.equal(html200Res.code, 'VISION_INVALID_RESPONSE');

  // 8. JSON 200 with ok: false MUST fail cleanly instead of reporting ok: true
  nextResp = {
    ok: true,
    status: 200,
    async text() { return JSON.stringify({ ok: false, code: 'UPSTREAM_GATEWAY_ERR', error: 'proxy rejected' }); },
  };
  const okFalse200Res = await client.analyzeVision({ imageBuffer: fakeJpeg, prompt: 'check' });
  assert.equal(okFalse200Res.ok, false);
  assert.equal(okFalse200Res.code, 'UPSTREAM_GATEWAY_ERR');
});

test('hubClient.analyzeVision honors its per-call deadline on successful and failed HTTP responses', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [status, callTimeout, deadline] of [[200, 12_000, 12_000], [429, 12_000, 12_000], [200, undefined, 15_000]]) {
    let requestSignal;
    const client = createHubClient({
      hubUrl: 'https://hub.example.test',
      timeoutMs: 30_000,
      fetchImpl: async (_, { signal }) => {
        requestSignal = signal;
        return { status, ok: status === 200, text: () => new Promise(() => {}) };
      },
    });
    const pending = client.analyzeVision({ imageBuffer: Buffer.of(1), prompt: 'check', timeoutMs: callTimeout });
    await new Promise(setImmediate);
    t.mock.timers.tick(deadline - 1);
    assert.equal(requestSignal.aborted, false, `HTTP ${status} should still be active before ${deadline}ms`);
    t.mock.timers.tick(1);
    assert.equal(requestSignal.aborted, true, `HTTP ${status} should abort at ${deadline}ms`);
    const result = await pending;
    assert.equal(result.code, 'VISION_TIMEOUT');
    assert.match(result.error, new RegExp(`${deadline}ms`));
  }
});

test('hubClient.analyzeVision preserves caller abort while reading a response body', async () => {
  for (const status of [200, 503]) {
    const caller = new AbortController();
    const client = createHubClient({ hubUrl: 'https://hub.example.test',
      fetchImpl: async () => ({ status, ok: status === 200, text() {
        caller.abort(new Error('caller cancelled'));
        return new Promise(() => {});
      } }),
    });
    const result = await client.analyzeVision({ imageBuffer: Buffer.of(1), prompt: 'check', signal: caller.signal });
    assert.deepEqual(result, { ok: false, status: 0, code: 'VISION_ABORTED', error: 'caller cancelled' });
  }
});

test('homeworkWiring uses stateless hubClient.analyzeVision with zero uploadAttachment/sendTurn calls when vision is configured', async (t) => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  const visionCalls = [];
  let uploadCalls = 0;
  let sendTurnCalls = 0;
  let resolveSessionCalls = 0;
  let nextVisionRes = {
    ok: true,
    text: '{"status":"distracted","reason":"在玩手机"}',
    parsedJson: { status: 'distracted', reason: '在玩手机' },
    provider: 'volcengine',
    model: 'doubao-vision',
    latencyMs: 210,
  };

  const integration = createGatewayHomeworkIntegration({
    options: {
      onnxPosture: false,
      captureHomeworkFrame: async () => fakeJpeg,
      postHomeworkSummary: async () => ({ ok: true }),
      homework: { calibrationDelayMs: 0, calibrationFrames: 1, localCheckIntervalMs: 60_000, vlmCheckIntervalMs: 0, tickIntervalMs: 60_000 },
    },
    postureDetector: { available: false, backend: 'vlm_only', reason: 'disabled', analyzeFrame: null },
    speak: async () => {},
    hubClient: {
      async analyzeVision(opts) {
        visionCalls.push(opts);
        return nextVisionRes;
      },
      async uploadAttachment() { uploadCalls += 1; return { attachmentId: 'att_should_not_run' }; },
      async sendTurn() { sendTurnCalls += 1; return { turnId: 't_should_not_run' }; },
      async waitForTurnReply() { return { status: 'completed', content: '{"status":"focused"}' }; },
    },
    resolveTargetSession: async () => { resolveSessionCalls += 1; return { ok: true, sessionId: 's_hw' }; },
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });
  t.after(() => integration.destroy());

  await integration.startHomework({ focusMinutes: 20, breakMinutes: 5 });
  assert.equal(integration.getState().detectionMode, 'vlm_only');

  const sample1 = await integration.controller.runMonitorSample();
  assert.equal(sample1.status, 'distracted');
  assert.equal(visionCalls.length, 1);
  assert.equal(visionCalls[0].featureTag, 'homework_posture');
  assert.equal(visionCalls[0].responseFormat, 'json');
  assert.equal(visionCalls[0].mimeType, 'image/jpeg');
  assert.equal(visionCalls[0].maxTokens, 160);
  assert.equal(visionCalls[0].timeoutMs, 12_000);
  assert.equal(uploadCalls, 0);
  assert.equal(sendTurnCalls, 0);
  assert.equal(resolveSessionCalls, 0);

  // Also handles ok response where parsedJson is null by falling back to text
  nextVisionRes = { ok: true, text: '{"status":"slouching","reason":"低头太近"}', parsedJson: null, provider: 'azure', model: 'gpt-4o-mini', latencyMs: 180 };
  const sample2 = await integration.controller.runMonitorSample();
  assert.equal(sample2.status, 'slouching');
  assert.equal(uploadCalls, 0);
  assert.equal(sendTurnCalls, 0);

  // hasVlm is true even when hubClient ONLY exposes analyzeVision (no uploadAttachment/sendTurn)
  const visionOnly = createGatewayHomeworkIntegration({
    options: {
      onnxPosture: false,
      captureHomeworkFrame: async () => fakeJpeg,
      postHomeworkSummary: async () => ({ ok: true }),
      homework: { calibrationDelayMs: 0, calibrationFrames: 1, vlmCheckIntervalMs: 0, tickIntervalMs: 60_000 },
    },
    speak: async () => {},
    hubClient: { async analyzeVision() { return { ok: true, parsedJson: { status: 'focused', reason: 'ok' }, text: '' }; } },
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });
  t.after(() => visionOnly.destroy());
  await visionOnly.startHomework();
  assert.equal(visionOnly.getState().detectionMode, 'vlm_only');
});

test('homeworkWiring never falls back to chat uploads when stateless vision is unavailable or blocked', async (t) => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  const warnings = [];
  let uploadCalls = 0;
  let sendTurnCalls = 0;
  let nextVisionRes = { ok: false, status: 503, code: 'VISION_NOT_CONFIGURED', error: 'Vision model not configured' };

  const integration = createGatewayHomeworkIntegration({
    options: {
      onnxPosture: false,
      captureHomeworkFrame: async () => fakeJpeg,
      postHomeworkSummary: async () => ({ ok: true }),
      homework: { calibrationDelayMs: 0, calibrationFrames: 1, localCheckIntervalMs: 60_000, vlmCheckIntervalMs: 0, tickIntervalMs: 60_000 },
    },
    speak: async () => {},
    hubClient: {
      async analyzeVision() { return nextVisionRes; },
      async uploadAttachment() { uploadCalls += 1; return { attachmentId: `att_legacy_${uploadCalls}` }; },
      async sendTurn() { sendTurnCalls += 1; return { turnId: `t_legacy_${sendTurnCalls}` }; },
      async waitForTurnReply() { return { status: 'completed', content: '{"status":"slouching","reason":"legacy vlm"}' }; },
    },
    resolveTargetSession: async () => ({ ok: true, sessionId: 's_legacy' }),
    logger: { info() {}, log() {}, warn(m) { warnings.push(String(m)); }, error() {} },
  });
  t.after(() => integration.destroy());

  await integration.startHomework();

  for (const unavailable of [nextVisionRes, ...[404, 405, 501].map((status) => ({ ok: false, status }))]) {
    nextVisionRes = unavailable;
    const result = await integration.controller.runMonitorSample();
    assert.equal(result.status, 'unknown');
    assert.equal(result.reason, 'vision_not_configured');
    assert.equal(uploadCalls, 0);
    assert.equal(sendTurnCalls, 0);
  }

  // 2. 429 CAPABILITY_BUDGET_EXCEEDED returns unknown WITHOUT falling back to legacy chat turns
  nextVisionRes = { ok: false, status: 429, code: 'CAPABILITY_BUDGET_EXCEEDED', error: 'Monthly vision budget exceeded' };
  const res429 = await integration.controller.runMonitorSample();
  assert.equal(res429.status, 'unknown');
  assert.equal(uploadCalls, 0);
  assert.equal(sendTurnCalls, 0);
  assert.ok(warnings.some((w) => w.includes('CAPABILITY_BUDGET_EXCEEDED')));

  // 2b. Transient/Vault 503 errors (VAULT_READ_FAILED, VAULT_DECRYPT_FAILED, generic 503) MUST NOT pollute chat history via legacy fallback
  for (const nonFallback503 of [
    { ok: false, status: 503, code: 'VAULT_READ_FAILED', error: 'storage glitch' },
    { ok: false, status: 503, code: 'VAULT_DECRYPT_FAILED', error: 'vault key mismatch' },
    { ok: false, status: 503, code: '', error: 'Service Unavailable' },
  ]) {
    nextVisionRes = nonFallback503;
    const resTransient = await integration.controller.runMonitorSample();
    assert.equal(resTransient.status, 'unknown');
    assert.equal(uploadCalls, 0, `503 (${nonFallback503.code || 'generic'}) must NOT fall back to uploadAttachment`);
    assert.equal(sendTurnCalls, 0, `503 (${nonFallback503.code || 'generic'}) must NOT fall back to sendTurn`);
  }

  const noVision = createGatewayHomeworkIntegration({
    options: {
      onnxPosture: false,
      captureHomeworkFrame: async () => fakeJpeg,
      postHomeworkSummary: async () => ({ ok: true }),
      homework: { calibrationDelayMs: 0, calibrationFrames: 1, vlmCheckIntervalMs: 0, tickIntervalMs: 60_000 },
    },
    speak: async () => {},
    hubClient: {
      async uploadAttachment() { assert.fail('no attachment fallback'); },
      async sendTurn() { assert.fail('no chat fallback'); },
    },
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });
  t.after(() => noVision.destroy());
  await noVision.startHomework();
  assert.equal(noVision.getState().detectionMode, 'timer_only');
  assert.equal((await noVision.controller.runMonitorSample()).reason, 'timer_only');
});

test('homeworkWiring wires STACKCHAN_HOMEWORK_SLOUCH_VLM_VERIFY and STACKCHAN_HOMEWORK_VLM_AUDIT_MS env controls (#1240)', async (t) => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  let visionCalls = 0;
  let nowMs = 5_000_000;
  const detector = {
    available: true,
    backend: 'onnxruntime-movenet',
    modelVariant: 'thunder',
    inputSize: 256,
    reason: 'ok',
    async analyzeFrame() { return { ok: true, status: 'focused', needsVlmVerify: false, reason: 'upright_or_writing' }; },
    async close() {},
  };

  const integration = createGatewayHomeworkIntegration({
    env: { STACKCHAN_HOMEWORK_SLOUCH_VLM_VERIFY: 'true', STACKCHAN_HOMEWORK_VLM_AUDIT_MS: '180000' },
    options: {
      postureDetector: detector,
      captureHomeworkFrame: async () => fakeJpeg,
      postHomeworkSummary: async () => ({ ok: true }),
      homework: { calibrationDelayMs: 0, calibrationFrames: 0, localCheckIntervalMs: 60_000, vlmCheckIntervalMs: 50_000, tickIntervalMs: 60_000, now: () => nowMs },
    },
    speak: async () => {},
    hubClient: {
      async analyzeVision({ prompt }) {
        visionCalls += 1;
        assert.match(prompt, /手机\/平板\/玩具/);
        return { ok: true, parsedJson: { status: 'focused', reason: '专心写字' } };
      },
    },
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });
  t.after(() => integration.destroy());

  await integration.startHomework({ speakPrompt: false });
  assert.equal(integration.getState().postureModelVariant, 'thunder');
  assert.equal(integration.getState().postureInputSize, 256);

  await integration.controller.runMonitorSample();
  assert.equal(visionCalls, 0);
  nowMs += 180_000;
  const audited = await integration.controller.runMonitorSample();
  assert.equal(visionCalls, 1);
  assert.equal(audited.vlmAudit, true);
  assert.equal(audited.status, 'focused');
});

