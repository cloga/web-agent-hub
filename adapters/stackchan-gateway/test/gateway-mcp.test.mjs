import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { createWerewolfClient } from '../src/werewolfClient.mjs';
import { createHttpControlClient, createStackChanMcpServer, MCP_TOOLS } from '../src/mcpServer.mjs';
import { decodeStackChanFrame, encodeStackChanFrame, STACKCHAN_MSG } from '../src/protocol.mjs';
import { createSpeechProvider } from '../src/speech.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

/**
 * Minimal masked RFC 6455 WebSocket client for integration tests.
 */
function connectMockStackChan({ port, path = '/ws', token = '', queryToken = '', deviceId = 'stackchan-01' }) {
  return new Promise((resolve, reject) => {
    const query = new URLSearchParams();
    if (deviceId) query.set('deviceId', deviceId);
    if (queryToken) query.set('token', queryToken);
    const qs = query.toString();
    const fullPath = qs ? `${path}?${qs}` : path;
    const wsKey = crypto.randomBytes(16).toString('base64');

    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    const binaryMessages = [];
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);

    const parseServerFrames = () => {
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0];
        const b1 = recvBuf[1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (recvBuf.length < 4) return;
          len = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (recvBuf.length < 10) return;
          len = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (recvBuf.length < offset + len) return;
        const payload = recvBuf.subarray(offset, offset + len);
        recvBuf = recvBuf.subarray(offset + len);

        if (opcode === 0x1) {
          const parsed = JSON.parse(payload.toString('utf8'));
          textMessages.push(parsed);
          emitter.emit('json', parsed);
        } else if (opcode === 0x2) {
          const copy = Buffer.from(payload);
          binaryMessages.push(copy);
          emitter.emit('binary', copy);
        } else if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, payload, { masked: true }));
        }
      }
    };

    socket.on('connect', () => {
      const headers = [
        `GET ${fullPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (token) headers.push(`Authorization: Bearer ${token}`);
      socket.write(`${headers.join('\r\n')}\r\n\r\n`);
    });

    socket.on('data', (chunk) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const headerEnd = recvBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerText = recvBuf.subarray(0, headerEnd).toString('utf8');
        if (!headerText.startsWith('HTTP/1.1 101')) {
          socket.destroy();
          reject(new Error(`WebSocket upgrade failed: ${headerText.split('\r\n')[0]}`));
          return;
        }
        upgraded = true;
        recvBuf = recvBuf.subarray(headerEnd + 4);
        resolve({
          socket,
          textMessages,
          binaryMessages,
          sendJson(obj) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
          },
          sendBinary(buf) {
            socket.write(encodeWsFrame(0x2, buf, { masked: true }));
          },
          waitForJson(predicate, timeoutMs = 10_000) {
            const existing = textMessages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                emitter.off('json', onMsg);
                rej(new Error('Timed out waiting for JSON message'));
              }, timeoutMs);
              const onMsg = (msg) => {
                if (predicate(msg)) {
                  clearTimeout(timer);
                  emitter.off('json', onMsg);
                  res(msg);
                }
              };
              emitter.on('json', onMsg);
            });
          },
          waitForBinary(predicate, timeoutMs = 10_000) {
            const existing = binaryMessages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                emitter.off('binary', onBin);
                rej(new Error('Timed out waiting for binary frame'));
              }, timeoutMs);
              const onBin = (buf) => {
                if (predicate(buf)) {
                  clearTimeout(timer);
                  emitter.off('binary', onBin);
                  res(buf);
                }
              };
              emitter.on('binary', onBin);
            });
          },
          close() {
            if (!socket.destroyed) {
              socket.write(encodeWsFrame(0x8, Buffer.alloc(0), { masked: true }));
              socket.end();
            }
          },
        });
        parseServerFrames();
      } else {
        parseServerFrames();
      }
    });

    socket.on('error', reject);
  });
}

function createMockHubServer() {
  const uploads = [];
  const turns = [];
  const stops = [];
  const messagesBySession = new Map();
  let turnCounter = 0;
  let turnReplyDelayMs = 0;
  let nextReplyContent = '**结果**：已完成检查。\n```js\nconsole.log("hidden");\n```\n桌面上有一台笔记本电脑。';

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const send = (status, data) => {
        const raw = JSON.stringify(data);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) });
        res.end(raw);
      };

      const attMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/attachments$/);
      if (req.method === 'POST' && attMatch) {
        const sessionId = decodeURIComponent(attMatch[1]);
        uploads.push({ sessionId, ...body });
        send(200, { id: `att_${uploads.length}`, filename: body.filename, mime: body.mime });
        return;
      }

      const turnMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/turns$/);
      if (req.method === 'POST' && turnMatch) {
        const sessionId = decodeURIComponent(turnMatch[1]);
        turnCounter += 1;
        const turnId = `turn_${turnCounter}`;
        turns.push({ sessionId, turnId, ...body });
        const list = messagesBySession.get(sessionId) || [];
        messagesBySession.set(sessionId, list);
        const publish = () => {
          list.push({
            id: `msg_${turnCounter}`,
            turnId,
            role: 'assistant',
            status: 'completed',
            content: nextReplyContent,
          });
        };
        if (turnReplyDelayMs > 0) {
          setTimeout(publish, turnReplyDelayMs);
        } else {
          publish();
        }
        send(200, { turnId });
        return;
      }

      const stopMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
      if (req.method === 'POST' && stopMatch) {
        const sessionId = decodeURIComponent(stopMatch[1]);
        stops.push({ sessionId });
        send(200, { ok: true });
        return;
      }

      const msgMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (req.method === 'GET' && msgMatch) {
        const sessionId = decodeURIComponent(msgMatch[1]);
        send(200, { messages: messagesBySession.get(sessionId) || [] });
        return;
      }

      send(404, { error: 'Not Found' });
    });
  });

  return {
    server,
    uploads,
    turns,
    stops,
    setReplyDelay(ms) {
      turnReplyDelayMs = ms;
    },
    setNextReply(content) {
      nextReplyContent = content;
    },
    start() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(server.address()));
      });
    },
    stop() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test('StackChan gateway + MCP end-to-end: WS auth, dynamic session switching, voice+video turn, barge-in, MCP stdio', async (t) => {
  const mockHub = createMockHubServer();
  const hubAddr = await mockHub.start();
  t.after(() => mockHub.stop());

  let mockAsrText = '看看桌子上有什么';
  const speechProvider = {
    ...createSpeechProvider({ provider: 'mock' }),
    async transcribe(audioBuf) {
      return { text: mockAsrText, confidence: 1, raw: { bytes: audioBuf.length } };
    },
  };

  const hubClient = createHubClient({
    hubUrl: `http://127.0.0.1:${hubAddr.port}`,
    pollIntervalMs: 20,
    turnTimeoutMs: 5000,
  });

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-secret-123',
    controlToken: 'ctrl-secret-456',
    defaultSessionId: 's_initial_01',
    sessionAliases: { chief: 's_chief_00' },
    speechProvider,
    hubClient,
  });
  const gwAddr = await gateway.start();
  t.after(() => gateway.stop());

  const baseUrl = `http://127.0.0.1:${gwAddr.port}`;

  // 1. WS rejects bad token
  await assert.rejects(
    () => connectMockStackChan({ port: gwAddr.port, token: 'wrong-token' }),
    /401/,
  );

  // 2. Device connects with valid token, sends hello, receives hello reply
  const dev = await connectMockStackChan({ port: gwAddr.port, token: 'dev-secret-123', deviceId: 'desk-bot' });
  t.after(() => dev.close());

  dev.sendJson({ type: 'hello', version: 2, transport: 'websocket' });
  const helloReply = await dev.waitForJson((m) => m.type === 'hello');
  assert.equal(helloReply.session_id, 's_initial_01');

  // 3. Dynamic session binding via HTTP POST /control/session
  const bindRes = await fetch(`${baseUrl}/control/session`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ctrl-secret-456',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sessionId: 's_http_02', alias: 'work' }),
  });
  assert.equal(bindRes.status, 200);
  const bindBody = await bindRes.json();
  assert.equal(bindBody.ok, true);
  assert.equal(bindBody.sessionId, 's_http_02');
  assert.equal(bindBody.alias, 'work');

  // 4. Full voice + video turn: push JPEG frames, listen:start -> OPUS -> listen:stop
  dev.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.JPEG, Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9])));
  dev.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.JPEG, Buffer.from([0xff, 0xd8, 0x03, 0x04, 0xff, 0xd9])));

  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  await dev.waitForBinary((b) => decodeStackChanFrame(b)?.msgType === STACKCHAN_MSG.ON_CAMERA);

  dev.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.OPUS, Buffer.from('fake-opus-audio-bytes')));
  dev.sendJson({ type: 'listen', state: 'stop' });

  const sttEcho = await dev.waitForJson((m) => m.type === 'stt' && m.text === '看看桌子上有什么');
  assert.equal(sttEcho.text, '看看桌子上有什么');

  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'start');
  const firstSentence = await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start');
  assert.match(firstSentence.text, /结果/);
  assert.doesNotMatch(firstSentence.text, /console\.log/);
  await dev.waitForBinary((b) => decodeStackChanFrame(b)?.msgType === STACKCHAN_MSG.OPUS);
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  assert.equal(mockHub.uploads.length, 2);
  assert.equal(mockHub.uploads[0].sessionId, 's_http_02');
  assert.equal(mockHub.turns.length, 1);
  assert.equal(mockHub.turns[0].sessionId, 's_http_02');
  assert.match(mockHub.turns[0].prompt, /\[StackChan 语音对话\]/);
  assert.ok(mockHub.turns[0].prompt.endsWith('看看桌子上有什么'));
  assert.equal(mockHub.turns[0].attachments.length, 2);

  // 5. Voice command dynamic session switch (intercepted locally, NOT sent to Hub)
  mockAsrText = '切换到会话 s_new_99';
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.OPUS, Buffer.from('voice-cmd-audio')));
  dev.sendJson({ type: 'listen', state: 'stop' });

  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('s_new_99'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(gateway.getStatus().activeSession.sessionId, 's_new_99');
  assert.equal(mockHub.turns.length, 1); // still 1 — voice command was not forwarded to Hub

  // 6. Barge-in abort cancels in-flight turn on its original session even after dynamic switch
  mockHub.setReplyDelay(1500);
  mockAsrText = '帮我分析一个很长的任务';
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.OPUS, Buffer.from('long-task-audio')));
  dev.sendJson({ type: 'listen', state: 'stop' });

  const dispatchDeadline = Date.now() + 2000;
  while (!mockHub.turns.some((turn) => turn.sessionId === 's_new_99') && Date.now() < dispatchDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(mockHub.turns.some((turn) => turn.sessionId === 's_new_99'), 'the original turn must actually have been sent');
  // Switch active session while turn on s_new_99 is still in flight
  gateway.bindSession('s_other_88', { reason: 'test_mid_turn_switch' });
  dev.sendJson({ type: 'abort', reason: 'wake_word_detected' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  const stopDeadline = Date.now() + 2000;
  while (!mockHub.stops.some((s) => s.sessionId === 's_new_99') && Date.now() < stopDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(mockHub.stops.some((s) => s.sessionId === 's_new_99'), 'abort must stop original turn session');
  assert.ok(!mockHub.stops.some((s) => s.sessionId === 's_other_88'), 'abort must not stop newly switched session');
  mockHub.setReplyDelay(0);

  // 7. MCP stdio JSON-RPC round-trip backed by HTTP control client
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const mcpResponses = [];
  let outBuf = '';
  stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      mcpResponses.push(JSON.parse(outBuf.slice(0, idx)));
      outBuf = outBuf.slice(idx + 1);
    }
  });

  const controlClient = createHttpControlClient({ baseUrl, controlToken: 'ctrl-secret-456' });
  const mcp = createStackChanMcpServer({ client: controlClient, input: stdin, output: stdout });
  mcp.start();
  t.after(() => mcp.stop());

  const rpc = async (req) => {
    const before = mcpResponses.length;
    stdin.write(`${JSON.stringify(req)}\n`);
    const deadline = Date.now() + 3000;
    while (mcpResponses.length === before && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(mcpResponses.length > before, `No MCP response for ${req.method}`);
    return mcpResponses[mcpResponses.length - 1];
  };

  const initRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initRes.result.serverInfo.name, 'stackchan-gateway');

  const listRes = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(listRes.result.tools.length, MCP_TOOLS.length);

  // MCP robot.bind_session
  const mcpBind = await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'robot.bind_session', arguments: { sessionId: 's_mcp_77', alias: 'demo' } },
  });
  const mcpBindData = JSON.parse(mcpBind.result.content[0].text);
  assert.equal(mcpBindData.ok, true);
  assert.equal(mcpBindData.sessionId, 's_mcp_77');

  // MCP robot.get_status
  const mcpStatus = await rpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'robot.get_status', arguments: {} },
  });
  const mcpStatusData = JSON.parse(mcpStatus.result.content[0].text);
  assert.equal(mcpStatusData.activeSession.sessionId, 's_mcp_77');
  assert.equal(mcpStatusData.connectedDevices.length, 1);

  // MCP robot.speak
  dev.textMessages.length = 0;
  const mcpSpeak = await rpc({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'robot.speak', arguments: { text: '主动播报测试完成。', emotion: 'happy' } },
  });
  assert.equal(JSON.parse(mcpSpeak.result.content[0].text).ok, true);
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('主动播报'));

  // MCP robot.capture_photo with per-call sessionId override
  const mcpPhoto = await rpc({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'robot.capture_photo',
      arguments: { seconds: 30, maxFrames: 2, sessionId: 's_override_88', uploadToHub: true, prompt: '识别画面' },
    },
  });
  const mcpPhotoData = JSON.parse(mcpPhoto.result.content[0].text);
  assert.equal(mcpPhotoData.ok, true);
  assert.equal(mcpPhotoData.sessionId, 's_override_88');
  assert.equal(mcpPhotoData.frameCount, 2);
  assert.ok(mockHub.turns.some((turn) => turn.sessionId === 's_override_88' && turn.prompt === '识别画面'));

  // MCP robot.emote_move
  dev.binaryMessages.length = 0;
  const mcpEmote = await rpc({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'robot.emote_move', arguments: { emotion: 'curious', pan: 15, tilt: -5 } },
  });
  assert.equal(JSON.parse(mcpEmote.result.content[0].text).ok, true);
  await dev.waitForBinary((b) => decodeStackChanFrame(b)?.msgType === STACKCHAN_MSG.CONTROL_MOTION);
});

test('Control API security: 401 when controlToken is missing/wrong, 403 when non-loopback without controlToken', async (t) => {
  // Case A: controlToken configured -> missing/wrong token returns 401
  const gwToken = createStackChanGateway({ host: '127.0.0.1', port: 0, controlToken: 'top-secret' });
  const addrA = await gwToken.start();
  t.after(() => gwToken.stop());

  const unauthRes = await fetch(`http://127.0.0.1:${addrA.port}/control/session`);
  assert.equal(unauthRes.status, 401);

  const wrongRes = await fetch(`http://127.0.0.1:${addrA.port}/control/session`, {
    headers: { 'X-Control-Token': 'wrong' },
  });
  assert.equal(wrongRes.status, 401);

  const okRes = await fetch(`http://127.0.0.1:${addrA.port}/control/session`, {
    headers: { 'X-Control-Token': 'top-secret' },
  });
  assert.equal(okRes.status, 200);

  // Case B: controlToken unset -> loopback allowed, non-loopback rejected with 403
  const gwLoopback = createStackChanGateway({ host: '127.0.0.1', port: 0, controlToken: '' });
  const addrB = await gwLoopback.start();
  t.after(() => gwLoopback.stop());

  const loopbackRes = await fetch(`http://127.0.0.1:${addrB.port}/control/session`);
  assert.equal(loopbackRes.status, 200);

  // Simulate a non-loopback socket hitting /control/session directly
  let capturedStatus = 0;
  let capturedBody = '';
  const fakeReq = {
    method: 'GET',
    url: '/control/session',
    headers: {},
    socket: { remoteAddress: '192.168.1.55' },
  };
  const fakeRes = {
    writeHead(status) {
      capturedStatus = status;
    },
    end(body) {
      capturedBody = String(body || '');
    },
  };
  await gwLoopback.handleHttpRequest(fakeReq, fakeRes);
  assert.equal(capturedStatus, 403);
  assert.match(capturedBody, /loopback/i);
});

test('Werewolf mode: binds via MCP, narrates public timeline with pan & Hub TTS, and submits human voice vote', async (t) => {
  const ttsRequests = [];
  const humanActions = [];
  const hubAudioBytes = Buffer.from('fake-hub-werewolf-tts-mp3-audio');

  let gameState = {
    gameId: 'game_ww_01',
    type: 'werewolf',
    phase: 'day_vote',
    round: 1,
    revision: 3,
    paused: false,
    seatCount: 3,
    mySeatId: 'seat_1',
    isHumanTurn: true,
    allowedActions: {
      active: true,
      action: 'vote',
      validTargets: [
        { seatId: 'seat_2', seatNumber: 2, label: '2号' },
        { seatId: 'seat_3', seatNumber: 3, label: '3号' },
      ],
    },
    seats: [
      { seatId: 'seat_1', seatNumber: 1, name: '一号人类', kind: 'human', alive: true },
      { seatId: 'seat_2', seatNumber: 2, name: '二号AI', kind: 'agent', alive: true, voice: 'zh-CN-YunxiNeural' },
      { seatId: 'seat_3', seatNumber: 3, name: '三号AI', kind: 'agent', alive: true, voice: 'zh-CN-XiaoyiNeural' },
    ],
    speeches: [
      { id: 'ev_3', seatId: 'seat_2', seatNumber: 2, seatLabel: '2号', voice: 'zh-CN-YunxiNeural', text: '我觉得三号很可疑。' },
    ],
    channels: {
      public: [
        { id: 'ev_1', kind: 'moderator', text: '天亮了，请开始投票。' },
        { id: 'ev_3', kind: 'speech', seatId: 'seat_2', seatNumber: 2, text: '我觉得三号很可疑。' },
      ],
      wolf_private: [
        { id: 'ev_2', kind: 'wolf_chat', seatId: 'seat_2', text: '绝密狼人频道：今晚刀一号。' },
      ],
    },
  };

  const mockWerewolfServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const sendJson = (status, data) => {
        const raw = JSON.stringify(data);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) });
        res.end(raw);
      };

      if (req.method === 'GET' && url.pathname === '/api/games/game_ww_01') {
        return sendJson(200, { game: gameState });
      }
      if (req.method === 'POST' && url.pathname === '/api/games/game_ww_01/tts') {
        ttsRequests.push(body);
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': hubAudioBytes.length });
        res.end(hubAudioBytes);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/games/game_ww_01/human-action') {
        humanActions.push(body);
        gameState = { ...gameState, revision: gameState.revision + 1, isHumanTurn: false, allowedActions: { active: false } };
        return sendJson(200, { ok: true, game: gameState });
      }
      if (req.method === 'POST' && url.pathname === '/api/games/game_ww_01/step') {
        return sendJson(200, { ok: true, stepped: false, waitingForHuman: Boolean(gameState.isHumanTurn), game: gameState });
      }
      sendJson(404, { error: 'Not Found' });
    });
  });

  const wwAddr = await new Promise((resolve) => {
    mockWerewolfServer.listen(0, '127.0.0.1', () => resolve(mockWerewolfServer.address()));
  });
  t.after(() => new Promise((resolve) => mockWerewolfServer.close(() => resolve())));

  const mockHub = createMockHubServer();
  const hubAddr = await mockHub.start();
  t.after(() => mockHub.stop());

  let mockAsrText = '投三号';
  const speechProvider = {
    ...createSpeechProvider({ provider: 'mock' }),
    async transcribe() {
      return { text: mockAsrText, confidence: 1, raw: {} };
    },
  };

  const werewolfClient = createWerewolfClient({
    hubUrl: `http://127.0.0.1:${wwAddr.port}`,
  });

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'ww-dev-token',
    controlToken: 'ww-ctrl-token',
    defaultSessionId: 's_normal_chat',
    speechProvider,
    hubClient: createHubClient({ hubUrl: `http://127.0.0.1:${hubAddr.port}`, pollIntervalMs: 20 }),
    werewolfClient,
    werewolfPollIntervalMs: 60_000,
  });
  const gwAddr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectMockStackChan({ port: gwAddr.port, token: 'ww-dev-token', deviceId: 'ww-bot' });
  t.after(() => dev.close());

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const mcpResponses = [];
  let outBuf = '';
  stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      mcpResponses.push(JSON.parse(outBuf.slice(0, idx)));
      outBuf = outBuf.slice(idx + 1);
    }
  });

  const controlClient = createHttpControlClient({
    baseUrl: `http://127.0.0.1:${gwAddr.port}`,
    controlToken: 'ww-ctrl-token',
  });
  const mcp = createStackChanMcpServer({ client: controlClient, input: stdin, output: stdout });
  mcp.start();
  t.after(() => mcp.stop());

  const rpc = async (req) => {
    const before = mcpResponses.length;
    stdin.write(`${JSON.stringify(req)}\n`);
    const deadline = Date.now() + 3000;
    while (mcpResponses.length === before && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(mcpResponses.length > before, `No MCP response for ${req.method}`);
    return mcpResponses[mcpResponses.length - 1];
  };

  // 1. Bind Werewolf game via MCP robot.bind_werewolf
  const bindRes = await rpc({
    jsonrpc: '2.0',
    id: 101,
    method: 'tools/call',
    params: {
      name: 'robot.bind_werewolf',
      arguments: { gameId: 'game_ww_01', seedExisting: false, autoStep: false, preferHubTts: true },
    },
  });
  const bindData = JSON.parse(bindRes.result.content[0].text);
  assert.equal(bindData.ok, true);
  assert.equal(bindData.state.active, true);
  assert.equal(bindData.state.gameId, 'game_ww_01');

  // 2. Verify public entries spoken with CONTROL_MOTION pan & Hub TTS, while wolf_private is NEVER spoken
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('三号很可疑'));
  const spokenTexts = dev.textMessages
    .filter((m) => m.type === 'tts' && m.state === 'sentence_start')
    .map((m) => m.text);
  assert.ok(spokenTexts.some((txt) => txt.includes('[裁判] 天亮了')), 'moderator public entry must be spoken with [裁判] prefix');
  assert.ok(spokenTexts.some((txt) => txt.includes('[2号] 我觉得三号很可疑')), 'AI seat public speech must be spoken with [2号] prefix');
  assert.ok(!spokenTexts.some((txt) => txt.includes('绝密狼人频道')), 'wolf_private entry must NEVER be spoken');

  const motionFrames = dev.binaryMessages
    .map((b) => decodeStackChanFrame(b))
    .filter((f) => f && f.msgType === STACKCHAN_MSG.CONTROL_MOTION);
  assert.ok(motionFrames.length >= 1, 'should send CONTROL_MOTION pan frame toward speaking seat');

  const opusFrames = dev.binaryMessages
    .map((b) => decodeStackChanFrame(b))
    .filter((f) => f && f.msgType === STACKCHAN_MSG.OPUS);
  assert.ok(ttsRequests.length >= 2, 'should request Hub /api/games/{id}/tts for public entries');
  assert.ok(
    opusFrames.some((f) => f.payload.equals(hubAudioBytes)),
    'should stream pre-synthesized Hub TTS audio buffer to device',
  );

  // 3. Human-turn voice input ("投三号") routes to human-action instead of normal chat session
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.OPUS, Buffer.from('vote-audio')));
  dev.sendJson({ type: 'listen', state: 'stop' });

  await dev.waitForJson((m) => m.type === 'stt' && m.text === '投三号');
  const deadlineVote = Date.now() + 3000;
  while (humanActions.length === 0 && Date.now() < deadlineVote) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(humanActions.length, 1);
  assert.equal(humanActions[0].action, 'vote');
  assert.equal(humanActions[0].targetSeatId, 'seat_3');
  assert.equal(mockHub.turns.length, 0, 'human Werewolf turn must NOT forward to normal Hub chat session');

  // 4. Voice command "退出狼人杀" unbinds cleanly
  mockAsrText = '退出狼人杀';
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.OPUS, Buffer.from('exit-audio')));
  dev.sendJson({ type: 'listen', state: 'stop' });

  await dev.waitForJson((m) => m.type === 'stt' && m.text === '退出狼人杀');
  const deadlineUnbind = Date.now() + 3000;
  while (gateway.getWerewolfState().active && Date.now() < deadlineUnbind) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(gateway.getWerewolfState().active, false);
  assert.equal(mockHub.turns.length, 0, 'voice exit command must NOT forward to normal Hub chat session');
});

test('Companion Stage: serves strict-CSP /stage assets, syncs WS clients via MCP robot.stage_show/stage_control and Werewolf updates', async (t) => {
  const mockGame = {
    gameId: 'game_stage_ww',
    phase: 'day_speech',
    round: 1,
    revision: 2,
    paused: false,
    seatCount: 2,
    mySeatId: 'seat_1',
    isHumanTurn: false,
    seats: [
      { seatId: 'seat_1', seatNumber: 1, name: '一号', alive: true, role: 'seer' },
      { seatId: 'seat_2', seatNumber: 2, name: '二号', alive: true, role: 'wolf' },
    ],
    speeches: [],
    channels: { public: [] },
  };

  const mockWerewolfClient = {
    async getGame() { return mockGame; },
    async stepGame() { return { ok: true, stepped: false, game: mockGame }; },
    async submitHumanAction() { return { ok: true, game: mockGame }; },
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-secret-123',
    controlToken: 'ctrl-secret-456',
    speechProvider: createSpeechProvider({ provider: 'mock' }),
    werewolfClient: mockWerewolfClient,
    werewolfPollIntervalMs: 60_000,
  });
  const gwAddr = await gateway.start();
  t.after(() => gateway.stop());

  const baseUrl = `http://127.0.0.1:${gwAddr.port}`;

  // 1. Static /stage assets return 200 with strict CSP header
  for (const [assetPath, expectedType] of [
    ['/stage', 'text/html'],
    ['/stage/styles.css', 'text/css'],
    ['/stage/app.js', 'application/javascript'],
  ]) {
    const res = await fetch(`${baseUrl}${assetPath}`);
    assert.equal(res.status, 200, `${assetPath} should return 200`);
    assert.ok((res.headers.get('content-type') || '').includes(expectedType), `${assetPath} content-type`);
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'none'") || csp.includes("script-src 'self'"), `${assetPath} must include strict CSP`);
    const body = await res.text();
    assert.ok(body.length > 0, `${assetPath} body should be non-empty`);
  }

  // 2. Unauthorized /stage/ws is rejected with 401
  await assert.rejects(
    connectMockStackChan({ port: gwAddr.port, path: '/stage/ws', deviceId: '' }),
    /401/,
  );

  // 3. Authorized /stage/ws?token=ctrl-secret-456 connects, stays out of devices map, and gets initial idle state
  const stageClient = await connectMockStackChan({
    port: gwAddr.port,
    path: '/stage/ws',
    deviceId: '',
    queryToken: 'ctrl-secret-456',
  });
  t.after(() => stageClient.close());

  const initMsg = await stageClient.waitForJson((m) => m.type === 'stage.state');
  assert.equal(initMsg.state.kind, 'idle');
  assert.equal(gateway.getStatus().connectedDevices.length, 0, 'stage client must not be added to hardware devices map');

  // Set up MCP server over stdio talking to gateway HTTP Control API
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const mcpResponses = [];
  let outBuf = '';
  stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      mcpResponses.push(JSON.parse(outBuf.slice(0, idx)));
      outBuf = outBuf.slice(idx + 1);
    }
  });

  const controlClient = createHttpControlClient({ baseUrl, controlToken: 'ctrl-secret-456' });
  const mcp = createStackChanMcpServer({ client: controlClient, input: stdin, output: stdout });
  mcp.start();
  t.after(() => mcp.stop());

  const rpc = async (req) => {
    const before = mcpResponses.length;
    stdin.write(`${JSON.stringify(req)}\n`);
    const deadline = Date.now() + 3000;
    while (mcpResponses.length === before && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(mcpResponses.length > before, `No MCP response for ${req.method}`);
    return mcpResponses[mcpResponses.length - 1];
  };

  const listRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.deepEqual(listRes.result.tools, MCP_TOOLS);
  assert.ok(listRes.result.tools.some((tool) => tool.name === 'robot.doa_status'));
  assert.ok(listRes.result.tools.some((tool) => tool.name === 'robot.doa_control'));

  // 4. MCP robot.stage_show -> video state broadcast
  stageClient.textMessages.length = 0;
  const showRes = await rpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'robot.stage_show',
      arguments: { kind: 'video', url: 'https://example.com/demo.mp4', title: 'Backtest Demo' },
    },
  });
  const showData = JSON.parse(showRes.result.content[0].text);
  assert.equal(showData.ok, true);
  const videoMsg = await stageClient.waitForJson((m) => m.type === 'stage.state' && m.state?.kind === 'video');
  assert.equal(videoMsg.state.url, 'https://example.com/demo.mp4');
  assert.equal(videoMsg.state.title, 'Backtest Demo');

  // 5. MCP robot.stage_control pause -> stage.control broadcast with paused: true
  stageClient.textMessages.length = 0;
  const pauseRes = await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'robot.stage_control', arguments: { action: 'pause' } },
  });
  const pauseData = JSON.parse(pauseRes.result.content[0].text);
  assert.equal(pauseData.ok, true);
  const pauseMsg = await stageClient.waitForJson((m) => m.type === 'stage.control' && m.action === 'pause');
  assert.equal(pauseMsg.state.paused, true);

  // 6. MCP robot.stage_control clear -> resets to idle
  stageClient.textMessages.length = 0;
  const clearRes = await rpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'robot.stage_control', arguments: { action: 'clear' } },
  });
  const clearData = JSON.parse(clearRes.result.content[0].text);
  assert.equal(clearData.ok, true);
  const clearMsg = await stageClient.waitForJson((m) => m.type === 'stage.state' && m.state?.kind === 'idle');
  assert.equal(clearMsg.state.kind, 'idle');

  // 7. Werewolf bind/unbind syncs spoiler-free werewolf view to stage
  stageClient.textMessages.length = 0;
  await rpc({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'robot.bind_werewolf', arguments: { gameId: 'game_stage_ww', autoStep: false, seedExisting: true } },
  });
  const wwMsg = await stageClient.waitForJson((m) => m.type === 'stage.werewolf');
  assert.equal(wwMsg.werewolf.gameId, 'game_stage_ww');
  assert.equal(wwMsg.state.kind, 'werewolf');
  assert.equal(wwMsg.werewolf.seats[0].role, undefined, 'roles must not leak before game finishes');

  stageClient.textMessages.length = 0;
  await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'robot.unbind_werewolf', arguments: {} } });
  const unbindMsg = await stageClient.waitForJson((m) => m.type === 'stage.state' && m.state?.kind === 'idle');
  assert.equal(unbindMsg.state.werewolf, null);
});

test('Speaker gaze wiring: drives attentive MCP postures on listen/think/speak/idle and routes emoteMove via set_head_angles', async (t) => {
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-gaze-123',
    controlToken: 'ctrl-gaze-456',
    pipelineMode: 'echo',
    visualGazeTracking: false,
    speechProvider: createSpeechProvider({ provider: 'mock' }),
  });
  const gwAddr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectMockStackChan({
    port: gwAddr.port,
    path: '/ws',
    token: 'dev-gaze-123',
    deviceId: 'sc-gaze-mcp',
  });
  t.after(() => dev.close());

  const getHeadCalls = () => dev.textMessages
    .filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_head_angles')
    .map((m) => m.payload.params.arguments);

  // 1. Hello with MCP enabled -> initial idle posture (yaw: 0, pitch: 8)
  dev.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000 } });
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_head_angles');
  assert.equal(getHeadCalls()[0].yaw, 0);
  assert.equal(getHeadCalls()[0].pitch, 8);

  // 2. Manual moveHead remembers speaker position, and emoteMove on MCP routes via set_head_angles (no binary CONTROL_MOTION)
  dev.textMessages.length = 0;
  dev.binaryMessages.length = 0;
  gateway.moveHead({ yaw: 15, pitch: 26, deviceId: 'sc-gaze-mcp' });
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_head_angles' && m.payload.params.arguments.yaw === 15);
  gateway.emoteMove({ pan: -25, deviceId: 'sc-gaze-mcp' });
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_head_angles' && m.payload.params.arguments.yaw === -25);
  const emoteCall = getHeadCalls().find((a) => a.yaw === -25);
  assert.equal(emoteCall.pitch, 26, 'emoteMove on MCP device should use remembered target pitch');
  assert.equal(dev.binaryMessages.length, 0, 'MCP emoteMove must not send binary CONTROL_MOTION');

  // 3. Listen start -> attentive listening posture at remembered target (yaw: 15, pitch: 26); stop -> thinking -> speaking -> idle
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start' });
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_head_angles' && m.payload.params.arguments.yaw === 15);
  dev.sendJson({ type: 'listen', state: 'stop', text: '你好呀' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_head_angles' && m.payload.params.arguments.pitch === 8);

  const calls = getHeadCalls();
  assert.ok(calls.some((a) => a.yaw === 15 && a.pitch === 26), 'listening/speaking must target remembered speaker pose');
  assert.ok(calls.some((a) => a.pitch === 30), 'thinking state must apply attentive tilt (+4 pitch)');
  assert.equal(calls[calls.length - 1].pitch, 8, 'post-turn idle must relax back to idlePitch (8)');
});

test('Werewolf HUD MCP: emits self.screen.set_werewolf_hud on bind, step/narration, and unbind', async (t) => {
  const baseSeats = Array.from({ length: 9 }, (_, i) => ({
    seatId: `seat_${i + 1}`,
    seatNumber: i + 1,
    kind: i + 1 === 5 ? 'human' : 'ai',
    model: i + 1 === 3 ? 'gpt-5.4' : '',
    alive: i + 1 !== 2,
    role: i === 0 ? 'wolf' : 'villager',
  }));
  let currentGame = {
    gameId: 'ww_hud_mcp_1',
    phase: 'night_wolf_kill',
    round: 1,
    revision: 1,
    paused: false,
    seatCount: 9,
    mySeatId: 'seat_5',
    isHumanTurn: false,
    seats: baseSeats,
    speeches: [],
    channels: { public: [] },
  };
  const mockWerewolfClient = {
    async getGame() { return currentGame; },
    async stepGame() {
      currentGame = {
        ...currentGame,
        phase: 'day_speech',
        round: 2,
        revision: 2,
        speeches: [{ id: 'sp_3', seatId: 'seat_3', seatNumber: 3, model: 'gpt-5.4' }],
        channels: { public: [{ id: 'sp_3', kind: 'speech', seatId: 'seat_3', text: '我是3号，我认为今晚平安夜。' }] },
      };
      return { ok: true, stepped: true, game: currentGame };
    },
    async submitHumanAction() { return { ok: true, game: currentGame }; },
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-hud-123',
    controlToken: 'ctrl-hud-456',
    speechProvider: createSpeechProvider({ provider: 'mock' }),
    werewolfClient: mockWerewolfClient,
    werewolfPollIntervalMs: 60_000,
    downlinkPacing: false,
  });
  const gwAddr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectMockStackChan({
    port: gwAddr.port,
    path: '/ws',
    token: 'dev-hud-123',
    deviceId: 'sc-hud-mcp',
  });
  t.after(() => dev.close());

  dev.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000 } });
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'initialize');

  const getHudCalls = () => dev.textMessages
    .filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.screen.set_werewolf_hud')
    .map((m) => m.payload.params.arguments);

  // 1. Bind emits initial night HUD
  dev.textMessages.length = 0;
  const bound = await gateway.bindWerewolf('ww_hud_mcp_1', { autoStep: false, seedExisting: true, preferHubTts: false });
  assert.equal(bound.ok, true);
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.screen.set_werewolf_hud' && m.payload.params.arguments.active === true);
  const bindHud = getHudCalls()[0];
  assert.equal(bindHud.theme, 'night');
  assert.equal(bindHud.alive_mask, 511 & ~(1 << 1));
  assert.equal(bindHud.human_seat, 5);
  assert.equal(JSON.stringify(bindHud).includes('wolf'), false);

  // 2. Step + narration emits day HUD with speaking_seat, speaker, and subtitle
  dev.textMessages.length = 0;
  await gateway.stepWerewolf();
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.screen.set_werewolf_hud' && m.payload.params.arguments.speaking_seat === 3);
  const speakHud = getHudCalls().find((h) => h.speaking_seat === 3);
  assert.equal(speakHud.theme, 'day');
  assert.equal(speakHud.speaker, '3号 · gpt-5.4');
  assert.equal(speakHud.subtitle, '我是3号，我认为今晚平安夜。');

  // 3. Unbind emits active: false to restore normal avatar
  dev.textMessages.length = 0;
  gateway.unbindWerewolf();
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.screen.set_werewolf_hud' && m.payload.params.arguments.active === false);
  const offHud = getHudCalls().at(-1);
  assert.equal(offHud.active, false);
  assert.equal(offHud.speaking_seat, 0);
});

test('Speaker gaze default: listen:start does NOT trigger self.camera.take_photo unless opted in', async (t) => {
  const prevEnv = process.env.STACKCHAN_VISUAL_GAZE;
  process.env.STACKCHAN_VISUAL_GAZE = 'true';
  t.after(() => {
    if (prevEnv === undefined) delete process.env.STACKCHAN_VISUAL_GAZE;
    else process.env.STACKCHAN_VISUAL_GAZE = prevEnv;
  });

  // Explicit visualGazeTracking: false must override STACKCHAN_VISUAL_GAZE='true'
  const gwOverride = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-nophoto-1',
    controlToken: 'ctrl-nophoto-1',
    visualGazeTracking: false,
    speechProvider: createSpeechProvider({ provider: 'mock' }),
  });
  const addr1 = await gwOverride.start();
  t.after(() => gwOverride.stop());

  const dev1 = await connectMockStackChan({ port: addr1.port, path: '/ws', token: 'dev-nophoto-1', deviceId: 'sc-nophoto-1' });
  t.after(() => dev1.close());
  dev1.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000 } });
  await dev1.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'initialize');
  dev1.textMessages.length = 0;
  dev1.sendJson({ type: 'listen', state: 'start' });
  await new Promise((r) => setTimeout(r, 80));
  const photoCalls1 = dev1.textMessages.filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.camera.take_photo');
  assert.equal(photoCalls1.length, 0, 'visualGazeTracking:false must not trigger self.camera.take_photo even when env=true');

  // Unset env + unset option -> default off on listen:start
  delete process.env.STACKCHAN_VISUAL_GAZE;
  const gwDefault = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-nophoto-2',
    controlToken: 'ctrl-nophoto-2',
    speechProvider: createSpeechProvider({ provider: 'mock' }),
  });
  const addr2 = await gwDefault.start();
  t.after(() => gwDefault.stop());

  const dev2 = await connectMockStackChan({ port: addr2.port, path: '/ws', token: 'dev-nophoto-2', deviceId: 'sc-nophoto-2' });
  t.after(() => dev2.close());
  dev2.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000 } });
  await dev2.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'initialize');
  dev2.textMessages.length = 0;
  dev2.sendJson({ type: 'listen', state: 'start' });
  await new Promise((r) => setTimeout(r, 80));
  const photoCalls2 = dev2.textMessages.filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.camera.take_photo');
  assert.equal(photoCalls2.length, 0, 'default listen:start must NOT trigger self.camera.take_photo');
});

test('Werewolf barge-in abort + voice dialog does NOT permanently pause Werewolf or abort in-flight stepGame', async (t) => {
  let stepAborted = false;
  let stepCalls = 0;
  const stepStarted = Promise.withResolvers();
  const releaseStep = Promise.withResolvers();

  let currentGame = {
    gameId: 'ww_barge_1',
    phase: 'night_wolves',
    round: 1,
    revision: 1,
    paused: false,
    seatCount: 9,
    mySeatId: 'seat_1',
    isHumanTurn: false,
    seats: Array.from({ length: 9 }, (_, i) => ({ seatId: `seat_${i + 1}`, seatNumber: i + 1, name: `${i + 1}号`, alive: true })),
    speeches: [],
    channels: { public: [] },
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-barge-1',
    controlToken: 'ctrl-barge-1',
    speechProvider: createSpeechProvider({ provider: 'mock' }),
    defaultSessionId: 's_barge_chat',
    hubClient: {
      async sendTurn() { return { turnId: 't_barge_1' }; },
      async waitForTurnReply() { return { status: 'completed', content: '我在呢，狼人杀继续跑着。' }; },
      async stopTurn() { return { ok: true }; },
    },
    werewolfClient: {
      async getGame() { return currentGame; },
      async stepGame(_id, { signal } = {}) {
        stepCalls += 1;
        stepStarted.resolve();
        signal?.addEventListener('abort', () => { stepAborted = true; });
        await releaseStep.promise;
        currentGame = {
          ...currentGame,
          phase: 'day_discuss',
          revision: 2,
          isHumanTurn: false,
          channels: { public: [{ id: 'mod_day1', kind: 'moderator', text: '天亮了，继续游戏。' }] },
        };
        return { ok: true, stepped: true, game: currentGame };
      },
      async submitHumanAction() { return { ok: true, game: currentGame }; },
    },
    werewolfPollIntervalMs: 60_000,
    downlinkPacing: false,
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectMockStackChan({ port: addr.port, path: '/ws', token: 'dev-barge-1', deviceId: 'sc-barge-1' });
  t.after(() => dev.close());
  dev.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000 } });
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'initialize');

  const bound = await gateway.bindWerewolf('ww_barge_1', { autoStep: false, seedExisting: true, preferHubTts: false });
  assert.equal(bound.ok, true);

  // Trigger an in-flight AI stepGame
  const stepPromise = gateway.stepWerewolf();
  await stepStarted.promise;

  // Simulate xiaozhi-esp32 wake word / button tap barge-in: abort -> listen:start -> listen:stop(text)
  dev.sendJson({ type: 'abort', reason: 'wake_word_detected' });
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  dev.sendJson({ type: 'listen', state: 'stop', text: '你好' });

  // Wait for dialog reply to finish speaking
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && String(m.text || '').includes('我在呢'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  await new Promise((r) => setTimeout(r, 40));

  // Werewolf must NOT be stuck in focusPaused/userPaused after dialog ends, and in-flight stepGame must NOT have aborted
  assert.equal(stepAborted, false, 'barge-in abort + dialog must NOT abort in-flight stepGame');
  assert.equal(gateway.getWerewolfState().focusPaused, false, 'Werewolf must auto-resume focus after dialog finishes');
  assert.equal(gateway.getWerewolfState().userPaused, false, 'hardware abort must NOT set permanent userPaused');

  // Complete in-flight stepGame -> Werewolf immediately narrates day_discuss announcement
  dev.textMessages.length = 0;
  releaseStep.resolve();
  await stepPromise;
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && String(m.text || '').includes('天亮了'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(stepCalls, 1);

  // Regression: abort during active dialog + 15ms gap before next listen:start must NOT drop queued Werewolf narration
  // Enter dialog #2 and confirm focusPaused=true BEFORE queuing new Werewolf narration so the 30ms poll cannot race ahead
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  for (let i = 0; i < 40 && !gateway.getWerewolfState().focusPaused; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(gateway.getWerewolfState().focusPaused, true);
  currentGame = {
    ...currentGame,
    revision: 3,
    isHumanTurn: false,
    channels: {
      public: [
        ...currentGame.channels.public,
        { id: 'mod_queued_after_abort', kind: 'moderator', text: '排队播报不能丢。' },
      ],
    },
  };
  dev.textMessages.length = 0;
  const spokenCountBeforeAbort = gateway.getWerewolfState().spokenCount;
  dev.sendJson({ type: 'abort', reason: 'wake_word_detected' });
  await new Promise((r) => setTimeout(r, 15));
  // Queued narration must NOT have been consumed or emitted in the 15ms abort->listen:start gap
  assert.equal(gateway.getWerewolfState().spokenCount, spokenCountBeforeAbort);
  assert.equal(dev.textMessages.some((m) => m.type === 'tts' && m.state === 'start'), false);

  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  dev.sendJson({ type: 'listen', state: 'stop', text: '再问一句' });
  const expectSpeech = (text) => dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && String(m.text || '').includes(text))
    .catch((error) => assert.fail(`${error.message}: expected ${text}; werewolf=${JSON.stringify(gateway.getWerewolfState())}; received ${JSON.stringify(dev.textMessages.filter((m) => m.type === 'tts' || m.type === 'stt'))}`));
  await expectSpeech('我在呢');
  // After dialog #2 finishes, the queued Werewolf narration plays completely intact
  await expectSpeech('排队播报不能丢');
});

test('Abort diagnostics & capturePhoto guard: spurious listen:start ignored during capturePhoto, explicit abort and normal listen:start still abort', async (t) => {
  const stopTurnCalls = [];
  let turnIndex = 0;
  let turnStarted = Promise.withResolvers();
  let releaseTurn = Promise.withResolvers();
  let lastTurnAborted = false;

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-photo-guard',
    controlToken: 'ctrl-photo-guard',
    defaultSessionId: 's_photo_guard',
    speechProvider: createSpeechProvider({ provider: 'mock' }),
    hubClient: {
      async uploadAttachment(_sid, { filename = 'frame.jpg', mime = 'image/jpeg' } = {}) {
        return { id: 'att_photo_guard', filename, mime };
      },
      async sendTurn() {
        turnIndex += 1;
        return { turnId: `t_photo_${turnIndex}` };
      },
      async waitForTurnReply(_sid, _tid, { signal } = {}) {
        lastTurnAborted = false;
        turnStarted.resolve();
        signal?.addEventListener('abort', () => {
          lastTurnAborted = true;
          releaseTurn.resolve();
        });
        await releaseTurn.promise;
        if (signal?.aborted) throw new Error('aborted');
        return { status: 'completed', content: '拍好了。' };
      },
      async stopTurn(sessionId, options) {
        stopTurnCalls.push({ sessionId, ...options });
        return { ok: true };
      },
    },
    downlinkPacing: false,
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const dev = await connectMockStackChan({
    port: addr.port,
    path: '/ws',
    token: 'dev-photo-guard',
    deviceId: 'sc-photo-guard',
  });
  t.after(() => dev.close());

  dev.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000 } });
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'initialize');

  const tools = await dev.waitForJson(m => m.payload?.method === 'tools/list');
  dev.sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id: tools.payload.id, result: { tools: [{ name: 'self.screen.show_image' }] } } });
  const confirmClear = async () => {
    const call = await dev.waitForJson(m => m.payload?.params?.name === 'self.screen.show_image', 1000);
    assert.equal(call.payload.params.arguments.clear, true);
    dev.sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id: call.payload.id, result: true } });
  };
  const pushVisionFrame = async () => {
    const res = await fetch(`http://127.0.0.1:${addr.port}/vision/explain`, {
      method: 'POST',
      headers: { Authorization: 'Bearer dev-photo-guard', 'Content-Type': 'image/jpeg', 'Device-Id': 'sc-photo-guard' },
      body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });
    assert.equal(res.status, 200);
  };

  // 1. Start an active turn, then start capturePhoto (waits on MCP camera frame)
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  dev.sendJson({ type: 'listen', state: 'stop', text: '帮我拍张照' });
  await turnStarted.promise;

  dev.textMessages.length = 0;
  const photoPromise1 = gateway.capturePhoto({ deviceId: 'sc-photo-guard', question: '看看桌面', timeoutMs: 2000 });
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.camera.take_photo');

  // Spurious listen:start during active capturePhoto must NOT call stopTurn or abort the active turn
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(stopTurnCalls.length, 0, 'spurious listen:start during capturePhoto must not call hubClient.stopTurn');
  assert.equal(lastTurnAborted, false, 'spurious listen:start during capturePhoto must not abort active turn');
  assert.equal(gateway.getDiagnostics().lastDiagnostics.lastAbortReason, '');
  assert.equal(gateway.getDiagnostics().lastDiagnostics.lastAbortAt, null);
  assert.equal(gateway.getStatus().connectedDevices[0].listening, false);

  // Finish capturePhoto by delivering a JPEG frame
  await pushVisionFrame();
  const photoRes1 = await photoPromise1;
  assert.equal(photoRes1.ok, true);
  assert.equal(photoRes1.frameCount, 1);

  // 2. Normal listen:start AFTER capturePhoto completes MUST still abort active turn and record lastAbortReason='listen_start'
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  await confirmClear();
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(stopTurnCalls.length, 1);
  assert.deepEqual(stopTurnCalls[0], { sessionId: 's_photo_guard', reason: 'voice_barge_in', turnId: 't_photo_1' });
  assert.equal(lastTurnAborted, true);
  const diagAfterListenStart = gateway.getDiagnostics().lastDiagnostics;
  assert.equal(diagAfterListenStart.lastAbortReason, 'listen_start');
  assert.ok(diagAfterListenStart.lastAbortAt && !Number.isNaN(Date.parse(diagAfterListenStart.lastAbortAt)));

  // 3. Explicit abort during active capturePhoto MUST still call stopTurn and record lastAbortReason='device_abort'
  turnStarted = Promise.withResolvers();
  releaseTurn = Promise.withResolvers();
  dev.sendJson({ type: 'listen', state: 'stop', text: '再拍一张' });
  await turnStarted.promise;

  dev.textMessages.length = 0;
  const photoPromise2 = gateway.capturePhoto({ deviceId: 'sc-photo-guard', question: '再拍', timeoutMs: 2000 });
  await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.camera.take_photo');

  dev.sendJson({ type: 'abort', reason: 'wake_word_detected' });
  await confirmClear();
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(stopTurnCalls.length, 2, 'explicit abort during capturePhoto must still call hubClient.stopTurn');
  assert.equal(lastTurnAborted, true, 'explicit abort during capturePhoto must still abort active turn');
  const diagAfterDeviceAbort = gateway.getDiagnostics().lastDiagnostics;
  assert.equal(diagAfterDeviceAbort.lastAbortReason, 'device_abort');
  assert.ok(diagAfterDeviceAbort.lastAbortAt && !Number.isNaN(Date.parse(diagAfterDeviceAbort.lastAbortAt)));

  await pushVisionFrame();
  await photoPromise2;
});

test('abortDeviceTurn sends tts:stop synchronously before slow hubClient.stopTurn resolves without late duplicate stop', async (t) => {
  const turnStarted = Promise.withResolvers();
  const releaseTurn = Promise.withResolvers();
  const releaseStopTurn = Promise.withResolvers();
  let stopTurnCalled = 0;

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-sync-stop',
    defaultSessionId: 's_sync_stop',
    pipelineMode: 'agent',
    streamingAsr: false,
    lanPresenceProbe: false,
    onnxVoiceprint: false,
    speechProvider: {
      configured: true,
      async synthesize() { return { audio: Buffer.from([1, 2, 3, 4]), mime: 'audio/mpeg' }; },
      async transcribe() { return { text: '' }; },
    },
    hubClient: {
      configured: true,
      async sendTurn() {
        turnStarted.resolve();
        return { sessionId: 's_sync_stop', turnId: 't_sync_stop' };
      },
      async stopTurn() {
        stopTurnCalled += 1;
        await releaseStopTurn.promise;
        return { ok: true };
      },
      async waitForTurnReply(_sid, _tid, { signal } = {}) {
        await new Promise((resolve) => {
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener('abort', resolve, { once: true });
          releaseTurn.promise.then(resolve);
        });
        return { status: 'aborted', content: '' };
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  const addr = await gateway.start();
  t.after(async () => { releaseTurn.resolve(); releaseStopTurn.resolve(); await gateway.stop(); });

  const dev = await connectMockStackChan({
    port: addr.port,
    path: '/ws',
    token: 'dev-sync-stop',
    deviceId: 'sc-sync-stop',
  });
  t.after(() => dev.close());
  dev.sendJson({ type: 'hello', version: 1, features: { mcp: false }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');

  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  dev.sendJson({ type: 'listen', state: 'stop', text: '讲个长故事' });
  await turnStarted.promise;

  dev.textMessages.length = 0;
  // Trigger barge-in while hubClient.stopTurn() is still pending
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(stopTurnCalled, 1, 'stopTurn should be invoked');

  const stopsBeforeResolve = dev.textMessages.filter((m) => m.type === 'tts' && m.state === 'stop').length;
  assert.equal(stopsBeforeResolve, 1, 'tts:stop must be emitted synchronously before stopTurn resolves');

  // Now resolve the slow stopTurn HTTP request and ensure no delayed second tts:stop is emitted
  releaseStopTurn.resolve();
  await new Promise((r) => setTimeout(r, 40));
  const stopsAfterResolve = dev.textMessages.filter((m) => m.type === 'tts' && m.state === 'stop').length;
  assert.equal(stopsAfterResolve, 1, 'resolving slow stopTurn must not emit a late duplicate tts:stop');
});



