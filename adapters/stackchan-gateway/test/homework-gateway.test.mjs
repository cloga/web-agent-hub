import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createStackChanGateway } from '../src/gateway.mjs';
import { HOMEWORK_SOCRATIC_PROMPT_HINT } from '../src/homeworkBridge.mjs';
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

test('gateway end-to-end: homework voice lifecycle, Socratic Q&A prompt hint, /stage WS controls, HTTP & MCP, and parent summary', async (t) => {
  const sentTurns = [];
  const postedSummaries = [];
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
    postHomeworkSummary: async (summary) => { postedSummaries.push(summary); },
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
  dev.clear();
  dev.sendJson({ type: 'listen', state: 'stop', text: '写完了' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(gateway.getHomeworkState().active, false);
  assert.equal(gateway.getStageState().kind, 'idle');
  assert.equal(postedSummaries.length, 1);
  assert.ok(postedSummaries[0].includes('三乘以四怎么算'));
  assert.ok(postedSummaries[0].includes('本地 ONNX'));
});

test('buildGatewayBundle registers all Homework Companion runtime modules', () => {
  for (const rel of ['src/onnxPosture.mjs', 'src/homeworkBridge.mjs', 'src/homeworkWiring.mjs', 'src/stageHomeworkFragment.mjs']) {
    assert.ok(GATEWAY_BUNDLE_FILES.includes(rel), `Missing ${rel} in GATEWAY_BUNDLE_FILES`);
  }
  const bundle = buildGatewayBundle();
  assert.ok(bundle.buffer.length > 0);
  assert.ok(bundle.bytes > 0);
  assert.ok(bundle.sha256);
});

test('Homework Mode on MCP device emits zero set_head_angles, preserves LEDs, requests fresh calibration photos, and omits hardcoded reasoningEffort:none', async (t) => {
  const sentTurns = [];
  const uploadedAttachments = [];
  let photoReqs = 0;
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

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

  // Seed a stale frame in visionBuffer (<4s old) before calibration to verify calibration skips cache and triggers fresh MCP photo
  await fetch(`http://127.0.0.1:${addr.port}/vision/explain`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', 'device-id': 'hw-mcp-robot' },
    body: fakeJpeg,
  });

  // Auto-respond to self.camera.take_photo MCP tool calls by uploading a fresh JPEG frame
  const respondToPhotos = setInterval(() => {
    const reqs = dev.messages.filter((m) => m.type === 'mcp' && m.payload?.method === 'tools/call' && m.payload?.params?.name === 'self.camera.take_photo');
    while (photoReqs < reqs.length) {
      photoReqs += 1;
      void fetch(`http://127.0.0.1:${addr.port}/vision/explain`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg', 'device-id': 'hw-mcp-robot' },
        body: fakeJpeg,
      });
    }
  }, 5);
  t.after(() => clearInterval(respondToPhotos));

  dev.clear();
  await gateway.startHomework({ focusMinutes: 20, breakMinutes: 5 });

  // Wait for calibration + opening speech + 1 local->VLM escalation check to run
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(photoReqs, 2, '2-frame calibration must bypass 4s visionBuffer cache and request 2 fresh MCP photos');
  assert.ok(uploadedAttachments.length >= 1, 'distracted_suspect escalation must call default verifyWithVlm');
  assert.ok(sentTurns.length >= 1, 'default verifyWithVlm must invoke hubClient.sendTurn');
  assert.equal('reasoningEffort' in sentTurns[0], false, 'verifyWithVlm must NOT hardcode reasoningEffort:none when binding leaves it unset');

  const mcpCallsAfterStart = dev.messages.filter((m) => m.type === 'mcp' && m.payload?.method === 'tools/call');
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
