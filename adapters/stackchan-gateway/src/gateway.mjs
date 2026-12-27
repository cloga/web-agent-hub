import crypto from 'node:crypto';
import http from 'node:http';
import { createWebSocketServer } from './wsServer.mjs';
import { STACKCHAN_MSG, encodeStackChanFrame, decodeStackChanFrame, parseXiaozhiJson, buildHelloReply, buildTtsState, buildSttMessage, buildEmotionMessage } from './protocol.mjs';
import { createVisionRingBuffer } from './visionBuffer.mjs';
import { createSessionRouter } from './sessionRouter.mjs';
import { extractSpokenSentences } from './spokenFilter.mjs';
import { createSpeechProvider, parseSpeechVoiceCommand } from './speech.mjs';
import { createHubClient } from './hubClient.mjs';
import { createWerewolfClient } from './werewolfClient.mjs';
import { createWerewolfController } from './werewolfBridge.mjs';
import { createStageHub, parseStageVoiceControl } from './stageHub.mjs';
import { STAGE_CSP, renderStageHtml, renderStageCss, renderStageJs } from './stagePage.mjs';
import { prepareUplinkPcm16, sendDownlinkAudio, buildOtaFirmwarePayload, createAutoVadTracker } from './audioCodec.mjs';

const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isPrivateOrLoopbackAddress(remoteAddress) {
  let addr = String(remoteAddress || '').trim().toLowerCase();
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  if (addr === '::1' || addr.startsWith('127.') || addr.startsWith('10.') || addr.startsWith('192.168.')) return true;
  const m = addr.match(/^172\.(\d{1,3})\./);
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function extractBearerToken(authHeader) {
  const match = typeof authHeader === 'string' ? authHeader.match(/^\s*Bearer\s+(.+?)\s*$/i) : null;
  return match ? match[1] : '';
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendStatic(res, contentType, body) {
  const text = String(body || '');
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'Content-Security-Policy': STAGE_CSP,
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('JSON body must be an object'), { statusCode: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createStackChanGateway(options = {}) {
  const {
    host = '127.0.0.1',
    port = 18790,
    deviceToken = '',
    controlToken = '',
    otaToken = '',
    allowedDeviceMacs = [],
    publicBaseUrl = '',
    defaultSessionId = '',
    sessionAliases = {},
    sessionStateFile = '',
    sessionRouter = createSessionRouter({ defaultSessionId, aliases: sessionAliases, stateFile: sessionStateFile }),
    speechProvider = createSpeechProvider(),
    hubUrl = '',
    authHeader = '',
    cookie = '',
    hostToken = '',
    hubClient = createHubClient({ hubUrl, authHeader, cookie, hostToken }),
    werewolfClient = null,
    werewolfPollIntervalMs = 2000,
    stageMediaDir = '',
    stageHub = null,
    visionBuffer = createVisionRingBuffer(),
    captureCameraOnListen = true,
    maxKeyframesPerTurn = 4,
    maxAudioBytesPerUtterance = 4 * 1024 * 1024,
    lanUrl = '',
    version = '0.1.0', firmwareVersion = '', firmwareUrl = '', firmwareForce = false, audioCodec = null,
    updateStatus = null, getUpdateStatus = null, logger = console,
  } = options;

  const cleanDeviceToken = String(deviceToken || '').trim();
  const cleanControlToken = String(controlToken || '').trim();
  const cleanOtaToken = String(otaToken || '').trim();
  const cleanPublicBaseUrl = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  const allowedMacSet = new Set(
    (Array.isArray(allowedDeviceMacs) ? allowedDeviceMacs : String(allowedDeviceMacs || '').split(','))
      .map((m) => String(m || '').trim().toLowerCase().replace(/[^0-9a-f]/g, ''))
      .filter((m) => m.length === 12),
  );
  const stage = stageHub || createStageHub({ mediaDir: stageMediaDir });
  const devices = new Map();

  function selectTargetDevices(deviceId = '') {
    if (!deviceId) return Array.from(devices.values());
    const dev = devices.get(String(deviceId));
    return dev ? [dev] : [];
  }

  const getSpeechProvider = () => (typeof speechProvider?.getProvider === 'function' ? speechProvider.getProvider() : '');

  function setSpeechProvider(provider) {
    if (typeof speechProvider?.setProvider !== 'function') {
      return { ok: false, error: 'Current speech provider does not support runtime switching.' };
    }
    return speechProvider.setProvider(provider);
  }

  function getStatus() {
    return {
      ok: true,
      connectedDevices: Array.from(devices.values()).map(({ id, mode, listening, lastSeenAt }) => ({ deviceId: id, mode, listening, lastSeenAt })),
      activeSession: sessionRouter.getActiveSession(),
      computeBinding: typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null,
      visionStats: visionBuffer.stats(),
      speechConfigured: Boolean(speechProvider?.configured),
      speechProvider: getSpeechProvider(),
      werewolf: werewolf.getState(),
      stage: stage.getState(),
      updateStatus: typeof getUpdateStatus === 'function' ? getUpdateStatus() : updateStatus,
    };
  }

  const bindSession = (sessionId, opts = {}) => sessionRouter.bindSession(sessionId, opts);
  const bindCompute = (binding = {}) => (typeof sessionRouter.bindCompute === 'function'
    ? sessionRouter.bindCompute(binding)
    : { ok: false, error: 'bindCompute unsupported.' });

  async function resolveTargetSession(overrideSessionId = '') {
    const resolved = sessionRouter.resolveSession(overrideSessionId);
    if (resolved.ok) return resolved;
    const cb = typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null;
    if (cb?.hostId && typeof hubClient?.createSession === 'function') {
      try {
        const created = await hubClient.createSession({ hostId: cb.hostId, title: 'StackChan' });
        if (created?.sessionId) {
          sessionRouter.bindSession(created.sessionId, { alias: 'stackchan', reason: 'compute_auto' });
          return { ok: true, sessionId: created.sessionId, source: 'compute_auto' };
        }
      } catch (err) {
        logger.warn?.(`[stackchan-gateway] auto-create session for host ${cb.hostId} failed: ${err?.message || err}`);
      }
    }
    return resolved;
  }

  async function speakToDevice(device, text, { emotion = 'neutral', style = '', voice = '', audio = null, pan = null, signal = null } = {}) {
    const cleanText = String(text || '').trim();
    const preAudio = Buffer.isBuffer(audio) ? audio : (audio instanceof Uint8Array ? Buffer.from(audio) : null);
    const hasPreAudio = Boolean(preAudio && preAudio.length > 0);
    const { sentences } = hasPreAudio ? { sentences: [] } : extractSpokenSentences(cleanText);
    const items = hasPreAudio ? [cleanText] : (sentences.length > 0 ? sentences : [cleanText].filter(Boolean));
    if (items.length === 0 && !hasPreAudio) return { spokenSentences: 0 };

    if (pan !== undefined && pan !== null && Number.isFinite(Number(pan)) && device.usesStackChanFrames !== false) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_MOTION, { pan: Number(pan) }));
    }
    if (emotion) device.conn.sendJson(buildEmotionMessage(emotion));
    device.conn.sendJson(buildTtsState('start'));

    let spokenSentences = 0;
    try {
      if (hasPreAudio) {
        if (!signal?.aborted && device.conn.readyState === 'open') {
          device.conn.sendJson(buildTtsState('sentence_start', cleanText));
          await sendDownlinkAudio(device, preAudio, { encodeFrame: encodeStackChanFrame, opusMsgType: STACKCHAN_MSG.OPUS, codec: audioCodec, signal, logger });
          device.conn.sendJson(buildTtsState('sentence_end', cleanText));
          spokenSentences = 1;
        }
      } else {
        const synthOpts = voice ? { style, voice } : { style };
        for (const sentence of items) {
          if (signal?.aborted || device.conn.readyState !== 'open') break;
          device.conn.sendJson(buildTtsState('sentence_start', sentence));
          if (speechProvider?.configured && typeof speechProvider.synthesize === 'function') {
            try {
              const synth = await speechProvider.synthesize(sentence, synthOpts);
              if (signal?.aborted || device.conn.readyState !== 'open') break;
              if (synth?.audio?.length > 0) {
                await sendDownlinkAudio(device, synth.audio, { encodeFrame: encodeStackChanFrame, opusMsgType: STACKCHAN_MSG.OPUS, codec: audioCodec, signal, logger });
              }
            } catch (err) {
              logger.warn?.(`[stackchan-gateway] TTS synthesis failed: ${err?.message || err}`);
            }
          }
          if (signal?.aborted || device.conn.readyState !== 'open') break;
          device.conn.sendJson(buildTtsState('sentence_end', sentence));
          spokenSentences += 1;
        }
      }
    } finally {
      if (device.conn.readyState === 'open') {
        device.conn.sendJson(buildTtsState('stop'));
        device.conn.sendJson(buildEmotionMessage('neutral'));
      }
    }
    return { spokenSentences };
  }

  async function speak({ text = '', emotion = 'neutral', style = '', voice = '', audio = null, pan = null, deviceId = '', skipStageSubtitle = false } = {}) {
    const cleanText = String(text || '').trim();
    const hasPreAudio = Boolean((Buffer.isBuffer(audio) || audio instanceof Uint8Array) && audio.length > 0);
    if (!cleanText && !hasPreAudio) return { ok: false, error: 'text is required' };
    const targets = selectTargetDevices(deviceId);
    if (targets.length === 0) {
      return { ok: false, error: deviceId ? `Device not connected: ${deviceId}` : 'No connected StackChan devices' };
    }
    if (!skipStageSubtitle && cleanText) {
      stage.updateSubtitle({
        author: 'StackChan',
        text: cleanText,
        emotion: emotion || 'neutral',
        session: sessionRouter.getActiveSession(),
      });
    }
    const results = await Promise.all(targets.map((d) => speakToDevice(d, cleanText, { emotion, style, voice, audio, pan })));
    return { ok: true, deviceCount: targets.length, spokenSentences: results.reduce((a, r) => a + r.spokenSentences, 0) };
  }

  function emoteMove({ emotion = '', pan = null, tilt = null, deviceId = '' } = {}) {
    const targets = selectTargetDevices(deviceId);
    if (targets.length === 0) {
      return { ok: false, error: deviceId ? `Device not connected: ${deviceId}` : 'No connected StackChan devices' };
    }
    const hasMotion = (pan !== null && pan !== undefined) || (tilt !== null && tilt !== undefined);
    for (const dev of targets) {
      if (emotion) {
        dev.conn.sendJson(buildEmotionMessage(String(emotion)));
        dev.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_AVATAR, { emotion: String(emotion) }));
      }
      if (hasMotion) {
        const motion = {};
        if (pan !== null && pan !== undefined) motion.pan = Number(pan);
        if (tilt !== null && tilt !== undefined) motion.tilt = Number(tilt);
        dev.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_MOTION, motion));
      }
    }
    return { ok: true, deviceCount: targets.length, emotion: emotion || null, pan: pan ?? null, tilt: tilt ?? null };
  }

  const resolvedWerewolfClient = werewolfClient || createWerewolfClient({
    hubUrl,
    authHeader: authHeader || options.hubAuthHeader || '',
    cookie: cookie || options.hubCookie || '',
    hostToken: hostToken || options.hubHostToken || '',
  });

  let latestStageWerewolfGame = null;

  const stageAwareWerewolfClient = {
    ...resolvedWerewolfClient,
    async getGame(gameId, opts) {
      const game = await resolvedWerewolfClient.getGame(gameId, opts);
      if (game?.gameId) {
        latestStageWerewolfGame = game;
        stage.updateWerewolf(game);
      }
      return game;
    },
    async stepGame(gameId, opts) {
      const res = await resolvedWerewolfClient.stepGame(gameId, opts);
      if (res?.game?.gameId) {
        latestStageWerewolfGame = res.game;
        stage.updateWerewolf(res.game);
      }
      return res;
    },
    async submitHumanAction(gameId, payload, opts) {
      const res = await resolvedWerewolfClient.submitHumanAction(gameId, payload, opts);
      if (res?.game?.gameId) {
        latestStageWerewolfGame = res.game;
        stage.updateWerewolf(res.game);
      }
      return res;
    },
  };

  const werewolf = createWerewolfController({
    werewolfClient: stageAwareWerewolfClient,
    speakItem: ({ text, voice, emotion, pan, audio, item }) => {
      if (text) {
        if (latestStageWerewolfGame) {
          stage.updateWerewolf(latestStageWerewolfGame, {
            speakingSeatNumber: item?.seatNumber || 0,
            speakingAuthor: item?.author || '裁判',
            subtitle: text,
            emotion: emotion || 'neutral',
          });
        } else {
          stage.updateSubtitle({
            author: item?.author || '裁判',
            text,
            emotion: emotion || 'neutral',
            seatNumber: item?.seatNumber || 0,
          });
        }
      }
      return speak({ text, voice, emotion, pan, audio, skipStageSubtitle: true });
    },
    emoteMove,
    pollIntervalMs: werewolfPollIntervalMs,
    logger,
  });

  function unbindWerewolf() {
    const res = werewolf.unbindGame();
    latestStageWerewolfGame = null;
    stage.updateWerewolf(null);
    return res;
  }

  async function capturePhoto({ seconds = 15, maxFrames = maxKeyframesPerTurn, prompt = '', sessionId = '', uploadToHub = false, deviceId = '' } = {}) {
    let frames = visionBuffer.sampleFrames({ seconds, maxFrames });
    let triggeredDeviceCapture = false;
    if (frames.length === 0) {
      const targets = selectTargetDevices(deviceId);
      if (targets.length > 0) {
        triggeredDeviceCapture = true;
        targets[0].conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.AIMED_TAKE_PHOTO));
        for (let i = 0; i < 10 && frames.length === 0; i += 1) {
          await sleep(50);
          frames = visionBuffer.sampleFrames({ seconds, maxFrames });
        }
      }
    }
    const result = {
      ok: true,
      frameCount: frames.length,
      triggeredDeviceCapture,
      frames: frames.map((f, index) => ({ index, ts: f.ts, size: f.size, changeScore: f.changeScore })),
    };
    if (uploadToHub || prompt) {
      const resolved = await resolveTargetSession(sessionId);
      if (!resolved.ok) return { ok: false, error: resolved.error, frameCount: frames.length };
      result.sessionId = resolved.sessionId;
      result.attachments = [];
      for (let i = 0; i < frames.length; i += 1) {
        result.attachments.push(await hubClient.uploadAttachment(resolved.sessionId, {
          buffer: frames[i].data,
          filename: `stackchan-frame-${frames[i].ts}-${i + 1}.jpg`,
          mime: 'image/jpeg',
        }));
      }
      if (prompt) {
        const cb = typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null;
        const turn = await hubClient.sendTurn(resolved.sessionId, {
          prompt: String(prompt),
          attachments: result.attachments,
          ...(cb?.model ? { model: cb.model } : {}),
          ...(cb?.reasoningEffort ? { reasoningEffort: cb.reasoningEffort } : {}),
          ...(cb?.contextTier ? { contextTier: cb.contextTier } : {}),
        });
        result.turnId = turn.turnId;
      }
    }
    return result;
  }

  async function abortDeviceTurn(device) {
    if (device.activeTurnAbort) {
      device.activeTurnAbort.abort(new Error('Device barge-in abort'));
      device.activeTurnAbort = null;
    }
    const targetSessionId = device.activeTurnSessionId || '';
    device.activeTurnSessionId = '';
    if (targetSessionId && typeof hubClient?.stopTurn === 'function') {
      await hubClient.stopTurn(targetSessionId).catch((err) => {
        logger.warn?.(`[stackchan-gateway] stopTurn failed: ${err?.message || err}`);
      });
    }
    if (device.conn.readyState === 'open') {
      device.conn.sendJson(buildTtsState('stop'));
      device.conn.sendJson(buildEmotionMessage('neutral'));
    }
  }

  async function handleListenStop(device, msg) {
    device.listening = false;
    device.autoVad?.reset();
    if (captureCameraOnListen && device.usesStackChanFrames !== false) device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.OFF_CAMERA));

    const rawChunks = device.audioChunks;
    device.audioChunks = [];
    device.audioBytes = 0;

    device.activeTurnAbort?.abort(new Error('Superseded by new turn'));
    const abortController = new AbortController();
    device.activeTurnAbort = abortController;
    device.activeTurnSessionId = '';

    try {
      let transcript = String(msg.text || '').trim();
      if (!transcript && rawChunks.length > 0 && speechProvider?.configured) {
        try {
          const audioBuf = await prepareUplinkPcm16(rawChunks, device, { codec: audioCodec, logger });
          transcript = String((await speechProvider.transcribe(audioBuf))?.text || '').trim();
        } catch (err) {
          if (abortController.signal.aborted) return;
          logger.warn?.(`[stackchan-gateway] STT failed: ${err?.message || err}`);
          await speakToDevice(device, '语音识别失败，请再试一次。', { emotion: 'sad', signal: abortController.signal });
          return;
        }
      }
      if (abortController.signal.aborted) return;

      device.conn.sendJson(buildSttMessage(transcript));
      if (!transcript) {
        device.conn.sendJson(buildEmotionMessage('neutral'));
        return;
      }

      if (werewolf.isActive() && (werewolf.getState().isHumanTurn || /^(?:退出|结束|停止|关闭)\s*(?:狼人杀|游戏|播报)/i.test(transcript))) {
        const wwRes = await werewolf.handleVoiceInput(transcript);
        if (wwRes?.unbound) stage.updateWerewolf(null);
        return;
      }

      const stageCmd = parseStageVoiceControl(transcript);
      if (stageCmd.matched) {
        stage.control({ action: stageCmd.action });
        await speakToDevice(device, '好的，已执行副屏操作。', { emotion: 'happy', signal: abortController.signal });
        return;
      }

      const speechCmd = parseSpeechVoiceCommand(transcript);
      if (speechCmd.matched) {
        const switched = setSpeechProvider(speechCmd.provider);
        const confirm = switched.ok ? `已切换语音提供方为 ${speechCmd.label}` : `切换语音失败：${switched.error}`;
        await speakToDevice(device, confirm, { emotion: switched.ok ? 'happy' : 'sad', signal: abortController.signal });
        return;
      }

      const voiceCmd = sessionRouter.parseVoiceCommand(transcript);
      if (voiceCmd.matched) {
        const bound = sessionRouter.bindSession(voiceCmd.target, { reason: 'voice' });
        const confirm = bound.ok ? `已切换到会话 ${bound.alias || bound.sessionId}` : `切换会话失败：${bound.error}`;
        await speakToDevice(device, confirm, { emotion: bound.ok ? 'happy' : 'sad', signal: abortController.signal });
        return;
      }

      const resolved = await resolveTargetSession();
      if (!resolved.ok) {
        await speakToDevice(device, '请先绑定目标会话或算力节点', { emotion: 'neutral', signal: abortController.signal });
        return;
      }

      device.activeTurnSessionId = resolved.sessionId;
      device.conn.sendJson(buildEmotionMessage('thinking'));
      const keyframes = visionBuffer.sampleFrames({ maxFrames: maxKeyframesPerTurn });
      const attachments = [];
      for (let i = 0; i < keyframes.length; i += 1) {
        if (abortController.signal.aborted) return;
        attachments.push(await hubClient.uploadAttachment(resolved.sessionId, {
          buffer: keyframes[i].data,
          filename: `stackchan-keyframe-${keyframes[i].ts}-${i + 1}.jpg`,
          mime: 'image/jpeg',
        }));
      }
      if (abortController.signal.aborted) return;

      const cb = typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null;
      const { turnId } = await hubClient.sendTurn(resolved.sessionId, {
        prompt: transcript,
        attachments,
        ...(cb?.model ? { model: cb.model } : {}),
        ...(cb?.reasoningEffort ? { reasoningEffort: cb.reasoningEffort } : {}),
        ...(cb?.contextTier ? { contextTier: cb.contextTier } : {}),
      });
      const reply = await hubClient.waitForTurnReply(resolved.sessionId, turnId, { signal: abortController.signal });
      if (abortController.signal.aborted || reply.status === 'aborted') return;

      if (reply.status !== 'completed' || !reply.content) {
        await speakToDevice(device, '抱歉，助手暂时没有返回结果。', { emotion: 'sad', signal: abortController.signal });
        return;
      }
      stage.updateSubtitle({
        author: 'StackChan',
        text: reply.content,
        emotion: 'happy',
        session: sessionRouter.getActiveSession(),
      });
      await speakToDevice(device, reply.content, { emotion: 'happy', signal: abortController.signal });
    } catch (err) {
      if (!abortController.signal.aborted) {
        logger.warn?.(`[stackchan-gateway] turn error: ${err?.message || err}`);
        await speakToDevice(device, '处理请求时发生错误。', { emotion: 'sad' });
      }
    } finally {
      if (device.activeTurnAbort === abortController) {
        device.activeTurnAbort = null;
        device.activeTurnSessionId = '';
      }
    }
  }

  function handleDeviceText(device, rawText) {
    device.lastSeenAt = new Date().toISOString();
    const msg = parseXiaozhiJson(rawText);
    if (!msg) return;

    if (msg.type === 'hello') {
      const ap = msg.audioParams;
      if (ap?.format) device.audioFormat = String(ap.format).trim().toLowerCase();
      if (Number.isFinite(Number(ap?.sample_rate))) device.audioSampleRate = Number(ap.sample_rate);
      if (Number.isFinite(Number(ap?.channels))) device.audioChannels = Number(ap.channels);
      if (Number.isFinite(Number(ap?.frame_duration))) device.audioFrameDurationMs = Number(ap.frame_duration);
      if (ap || msg.transport === 'websocket') device.usesStackChanFrames = false;
      device.conn.sendJson(buildHelloReply({ sessionId: sessionRouter.getActiveSession().sessionId || 'unbound', audioParams: { format: device.audioFormat || 'opus', sample_rate: device.audioSampleRate || 16000, channels: device.audioChannels || 1, frame_duration: device.audioFrameDurationMs || 60 } }));
    } else if (msg.type === 'session' && msg.action === 'bind') {
      const bound = sessionRouter.bindSession(msg.sessionId || msg.alias || '', { alias: msg.sessionId && msg.alias ? msg.alias : '', reason: 'device' });
      device.conn.sendJson({ type: 'session', ok: bound.ok, sessionId: bound.sessionId || '', alias: bound.alias || '', ...(bound.error ? { error: bound.error } : {}) });
    } else if (msg.type === 'listen' && msg.state === 'start') {
      if (device.activeTurnAbort) void abortDeviceTurn(device);
      device.mode = msg.mode || device.mode;
      device.audioChunks = [];
      device.audioBytes = 0;
      device.listening = true;
      device.autoVad?.reset();
      device.conn.sendJson(buildEmotionMessage('listening'));
      if (captureCameraOnListen && device.usesStackChanFrames !== false) device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
    } else if (msg.type === 'listen' && msg.state === 'stop') {
      void handleListenStop(device, msg);
    } else if (msg.type === 'abort') {
      device.autoVad?.reset();
      void abortDeviceTurn(device);
    }
  }

  function handleDeviceBinary(device, buf) {
    device.lastSeenAt = new Date().toISOString();
    const decoded = decodeStackChanFrame(buf);
    if (!decoded) {
      device.usesStackChanFrames = false;
      if (device.listening && device.audioBytes + buf.length <= maxAudioBytesPerUtterance) {
        device.audioChunks.push(Buffer.from(buf));
        device.audioBytes += buf.length;
        device.autoVad?.observeFrame();
      }
      return;
    }
    device.usesStackChanFrames = true;
    if (decoded.msgType === STACKCHAN_MSG.OPUS) {
      if (device.listening && device.audioBytes + decoded.payload.length <= maxAudioBytesPerUtterance) {
        device.audioChunks.push(Buffer.from(decoded.payload));
        device.audioBytes += decoded.payload.length;
        device.autoVad?.observeFrame();
      }
    } else if (decoded.msgType === STACKCHAN_MSG.JPEG) {
      visionBuffer.push(decoded.payload, { deviceId: device.id });
    } else if (decoded.msgType === STACKCHAN_MSG.PING) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.PONG));
    }
  }

  function checkStageAuth(req, url) {
    if (cleanControlToken || cleanDeviceToken) {
      const candidate = extractBearerToken(req.headers.authorization) || String(url.searchParams.get('token') || '').trim();
      if (cleanControlToken && safeTokenEqual(candidate, cleanControlToken)) return true;
      if (cleanDeviceToken && safeTokenEqual(candidate, cleanDeviceToken)) return true;
      return false;
    }
    return LOOPBACK_ADDRS.has(String(req.socket?.remoteAddress || '').trim());
  }

  function checkControlAuth(req, res) {
    if (cleanControlToken) {
      const provided = extractBearerToken(req.headers.authorization) || String(req.headers['x-control-token'] || '').trim();
      if (!safeTokenEqual(provided, cleanControlToken)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized control request' });
        return false;
      }
      return true;
    }
    if (!LOOPBACK_ADDRS.has(String(req.socket?.remoteAddress || '').trim())) {
      sendJson(res, 403, { ok: false, error: 'Control API requires loopback or STACKCHAN_CONTROL_TOKEN' });
      return false;
    }
    return true;
  }

  async function handleHttpRequest(req, res) {
    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Bad Request' });
    }
    const { pathname } = reqUrl;
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) return sendJson(res, 200, getStatus());

    if ((method === 'GET' || method === 'POST') && (pathname === '/xiaozhi/ota' || pathname === '/xiaozhi/ota/')) {
      if (cleanOtaToken) {
        const candidate = extractBearerToken(req.headers.authorization)
          || String(req.headers['x-ota-token'] || '').trim()
          || String(reqUrl.searchParams.get('token') || '').trim();
        if (!safeTokenEqual(candidate, cleanOtaToken)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized OTA request' });
        }
      } else if (!isPrivateOrLoopbackAddress(req.socket?.remoteAddress)) {
        return sendJson(res, 403, { ok: false, error: 'OTA endpoint is restricted to loopback or private LAN clients' });
      }
      if (allowedMacSet.size > 0) {
        const deviceMac = String(req.headers['device-id'] || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '');
        if (!allowedMacSet.has(deviceMac)) {
          return sendJson(res, 403, { ok: false, error: 'Device MAC is not in STACKCHAN_ALLOWED_MACS allowlist' });
        }
      }
      let wsUrl = '';
      if (cleanPublicBaseUrl) {
        try {
          const parsedPublic = new URL(cleanPublicBaseUrl);
          if (parsedPublic.host && ['https:', 'http:', 'wss:', 'ws:'].includes(parsedPublic.protocol)) {
            const wsProto = (parsedPublic.protocol === 'https:' || parsedPublic.protocol === 'wss:') ? 'wss' : 'ws';
            wsUrl = `${wsProto}://${parsedPublic.host}${parsedPublic.pathname.replace(/\/+$/, '')}/ws`;
          }
        } catch { /* fall back to request host */ }
      }
      if (!wsUrl) {
        const https = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
        const reqHost = String(req.headers.host || '').trim();
        const parsedLan = !reqHost && lanUrl ? new URL(lanUrl) : null;
        const wsProto = https || parsedLan?.protocol === 'https:' ? 'wss' : 'ws';
        wsUrl = `${wsProto}://${reqHost || parsedLan?.host || `${host}:${port}`}/ws`;
      }
      return sendJson(res, 200, {
        websocket: { url: wsUrl, token: cleanDeviceToken },
        server_time: { timestamp: Date.now(), timezone_offset: -new Date().getTimezoneOffset() },
        firmware: buildOtaFirmwarePayload({ version, firmwareVersion, firmwareUrl, firmwareForce }),
      });
    }

    if (method === 'GET' && pathname === '/stage') return sendStatic(res, 'text/html; charset=utf-8', renderStageHtml());
    if (method === 'GET' && pathname === '/stage/styles.css') return sendStatic(res, 'text/css; charset=utf-8', renderStageCss());
    if (method === 'GET' && pathname === '/stage/app.js') return sendStatic(res, 'application/javascript; charset=utf-8', renderStageJs());
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/stage/media/')) {
      if (!checkStageAuth(req, reqUrl)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized stage media request' });
      }
      let filename;
      try {
        filename = decodeURIComponent(pathname.slice('/stage/media/'.length));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Invalid media filename' });
      }
      return stage.serveMediaFile(filename, req, res);
    }

    if (pathname.startsWith('/control/')) {
      if (!checkControlAuth(req, res)) return;
      try {
        if (method === 'GET' && pathname === '/control/session') return sendJson(res, 200, sessionRouter.getActiveSession());
        if (method === 'GET' && pathname === '/control/werewolf') return sendJson(res, 200, werewolf.getState());
        if (method === 'GET' && pathname === '/control/stage') return sendJson(res, 200, stage.getState());
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const handlers = {
            '/control/session': () => sessionRouter.bindSession(body.sessionId, { alias: body.alias || '', reason: body.reason || 'control_api' }),
            '/control/aliases': () => sessionRouter.setAlias(body.alias, body.sessionId),
            '/control/speak': () => speak(body),
            '/control/speech': () => setSpeechProvider(body.provider),
            '/control/photo': () => capturePhoto(body),
            '/control/emote': () => emoteMove(body),
            '/control/werewolf/bind': () => werewolf.bindGame(body.gameId, {
              autoStep: body.autoStep,
              seedExisting: body.seedExisting,
              preferHubTts: body.preferHubTts,
            }),
            '/control/werewolf/unbind': () => unbindWerewolf(),
            '/control/werewolf/step': () => werewolf.stepNow(),
            '/control/stage/show': () => stage.show(body),
            '/control/stage/control': () => stage.control(body),
          };
          if (Object.prototype.hasOwnProperty.call(handlers, pathname)) {
            const result = await handlers[pathname]();
            return sendJson(res, result.ok ? 200 : 400, result);
          }
        }
      } catch (err) {
        return sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || 'Internal Error' });
      }
    }
    sendJson(res, 404, { ok: false, error: 'Not Found' });
  }

  const httpServer = http.createServer((req, res) => { void handleHttpRequest(req, res); });

  const wss = createWebSocketServer({
    httpServer,
    pathMatcher: (p) => p === '/ws' || p === '/stackChan/ws' || p === '/stage/ws',
    authenticate: (req, url) => {
      if (url.pathname === '/stage/ws') {
        return checkStageAuth(req, url) ? { authenticated: true, stage: true } : false;
      }
      if (cleanDeviceToken) {
        const candidate = extractBearerToken(req.headers.authorization) || String(url.searchParams.get('token') || '').trim();
        return safeTokenEqual(candidate, cleanDeviceToken) ? { authenticated: true } : false;
      }
      if (LOOPBACK_ADDRS.has(String(req.socket?.remoteAddress || '').trim())) {
        return { authenticated: true, loopback: true };
      }
      return false;
    },
  });

  wss.on('connection', (conn) => {
    if (conn.url.pathname === '/stage/ws') {
      stage.attachClient(conn);
      conn.on('text', (raw) => {
        const msg = parseXiaozhiJson(raw);
        if (msg?.type === 'stage.human_action' && msg.text && werewolf.isActive()) {
          void werewolf.handleVoiceInput(String(msg.text)).then((res) => {
            if (res?.unbound) stage.updateWerewolf(null);
          });
        }
      });
      return;
    }
    const id = String(conn.url.searchParams.get('deviceId') || conn.req.headers['x-device-id'] || '').trim() || conn.id;
    const device = { id, conn, mode: 'manual', listening: false, audioChunks: [], audioBytes: 0, activeTurnAbort: null, activeTurnSessionId: '', lastSeenAt: new Date().toISOString() };
    device.autoVad = createAutoVadTracker({ device, codec: audioCodec, logger, onSpeechEnd: (info) => { void handleListenStop(device, info); } });
    devices.set(id, device);
    conn.on('text', (text) => handleDeviceText(device, text));
    conn.on('binary', (buf) => handleDeviceBinary(device, buf));
    conn.on('close', () => {
      device.autoVad?.reset();
      device.activeTurnAbort?.abort(new Error('Device disconnected'));
      if (devices.get(id) === device) devices.delete(id);
    });
  });

  const start = () => new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => { httpServer.off('error', reject); resolve(httpServer.address()); });
  });

  const stop = () => new Promise((resolve) => {
    unbindWerewolf();
    stage.close();
    wss.close();
    if (!httpServer.listening) return resolve();
    httpServer.close(() => resolve());
  });

  return {
    start, stop, getStatus, getSpeechProvider, setSpeechProvider, bindSession, bindCompute,
    speak, capturePhoto, emoteMove, bindWerewolf: werewolf.bindGame, unbindWerewolf,
    stepWerewolf: werewolf.stepNow, getWerewolfState: werewolf.getState,
    stageShow: stage.show, stageControl: stage.control, getStageState: stage.getState,
    address: () => httpServer.address(), handleHttpRequest, httpServer,
  };
}
