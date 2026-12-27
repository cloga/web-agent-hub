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
import { prepareUplinkWav, sendDownlinkAudio } from './audioCodec.mjs';
import { createAutoListenVad } from './vad.mjs';
import {
  LOOPBACK_ADDRS,
  safeTokenEqual,
  extractBearerToken,
  parseAllowedMacSet,
  checkStageRequestAuth,
  checkControlRequestAuth,
  createGatewayHttpHandler,
} from './httpHelpers.mjs';

export const PIPELINE_MODES = Object.freeze(['agent', 'echo', 'stt_only']);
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
    pipelineMode = 'agent', vad = null, downlinkPacing = true, downlinkPrebufferFrames = 3,
    updateStatus = null, getUpdateStatus = null, logger = console,
  } = options;

  const cleanDeviceToken = String(deviceToken || '').trim();
  const cleanControlToken = String(controlToken || '').trim();
  const cleanOtaToken = String(otaToken || '').trim();
  const cleanPublicBaseUrl = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  const allowedMacSet = parseAllowedMacSet(allowedDeviceMacs);
  const stage = stageHub || createStageHub({ mediaDir: stageMediaDir });
  const devices = new Map();
  const initialMode = String(pipelineMode || 'agent').trim().toLowerCase();
  let activePipelineMode = PIPELINE_MODES.includes(initialMode) ? initialMode : 'agent';
  const lastDiagnostics = {
    lastSttText: '',
    lastSttAt: null,
    lastSttBytes: 0,
    lastTtsPackets: 0,
    lastTtsAt: null,
    lastVadReason: '',
    lastError: '',
  };

  function supportsStackChanFrames(device) {
    return device?.usesStackChanFrames !== false;
  }

  function stopDeviceVad(device) {
    if (device?.vad) {
      device.vad.stop();
      device.vad = null;
    }
  }

  function selectTargetDevices(deviceId = '') {
    if (!deviceId) return Array.from(devices.values());
    const dev = devices.get(String(deviceId));
    return dev ? [dev] : [];
  }

  const getSpeechProvider = () => (typeof speechProvider?.getProvider === 'function' ? speechProvider.getProvider() : '');
  const getSpeechVoice = () => (typeof speechProvider?.getVoice === 'function' ? speechProvider.getVoice() : '');
  const setSpeechProvider = (provider, opts = {}) => (typeof speechProvider?.setProvider === 'function'
    ? speechProvider.setProvider(provider, opts)
    : { ok: false, error: 'Current speech provider does not support runtime switching.' });

  const getPipelineMode = () => activePipelineMode;

  function setPipelineMode(nextMode) {
    const normalized = String(nextMode || '').trim().toLowerCase();
    if (!PIPELINE_MODES.includes(normalized)) {
      return { ok: false, error: `mode must be one of: ${PIPELINE_MODES.join(', ')}.` };
    }
    activePipelineMode = normalized;
    return { ok: true, mode: activePipelineMode, modes: PIPELINE_MODES };
  }

  function getStatus() {
    return {
      ok: true,
      pipelineMode: activePipelineMode,
      connectedDevices: Array.from(devices.values()).map((d) => ({
        deviceId: d.id,
        mode: d.mode,
        listening: d.listening,
        protocolVersion: d.protocolVersion ?? null,
        usesStackChanFrames: d.usesStackChanFrames ?? null,
        audioFormat: d.audioFormat || '',
        audioSampleRate: d.audioSampleRate || 16000,
        audioFrameDurationMs: d.audioFrameDurationMs || 60,
        uplinkFrames: d.uplinkFrames || 0,
        downlinkPackets: d.downlinkPackets || 0,
        lastVadReason: d.lastVadReason || '',
        lastSeenAt: d.lastSeenAt,
      })),
      activeSession: sessionRouter.getActiveSession(),
      computeBinding: typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null,
      visionStats: visionBuffer.stats(),
      speechConfigured: Boolean(speechProvider?.configured),
      speechProvider: getSpeechProvider(),
      speechVoice: getSpeechVoice(),
      lastDiagnostics: { ...lastDiagnostics },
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
    if (items.length === 0 && !hasPreAudio) return { spokenSentences: 0, sentPackets: 0 };

    if (pan !== undefined && pan !== null && Number.isFinite(Number(pan)) && supportsStackChanFrames(device)) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_MOTION, { pan: Number(pan) }));
    }
    if (emotion) device.conn.sendJson(buildEmotionMessage(emotion));
    device.conn.sendJson(buildTtsState('start'));

    let spokenSentences = 0;
    let sentPackets = 0;
    const downlinkOpts = {
      encodeFrame: encodeStackChanFrame,
      opusMsgType: STACKCHAN_MSG.OPUS,
      codec: audioCodec,
      signal,
      logger,
      pacing: downlinkPacing,
      prebufferFrames: downlinkPrebufferFrames,
    };
    try {
      if (hasPreAudio) {
        if (!signal?.aborted && device.conn.readyState === 'open') {
          device.conn.sendJson(buildTtsState('sentence_start', cleanText));
          sentPackets += await sendDownlinkAudio(device, preAudio, downlinkOpts);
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
                sentPackets += await sendDownlinkAudio(device, synth.audio, downlinkOpts);
              }
            } catch (err) {
              lastDiagnostics.lastError = String(err?.message || err).slice(0, 200);
              logger.warn?.(`[stackchan-gateway] TTS synthesis failed: ${err?.message || err}`);
            }
          }
          if (signal?.aborted || device.conn.readyState !== 'open') break;
          device.conn.sendJson(buildTtsState('sentence_end', sentence));
          spokenSentences += 1;
        }
      }
    } finally {
      if (sentPackets > 0) {
        device.downlinkPackets = (device.downlinkPackets || 0) + sentPackets;
        lastDiagnostics.lastTtsPackets = sentPackets;
        lastDiagnostics.lastTtsAt = new Date().toISOString();
      }
      if (device.conn.readyState === 'open') {
        device.conn.sendJson(buildTtsState('stop'));
        device.conn.sendJson(buildEmotionMessage('neutral'));
      }
    }
    return { spokenSentences, sentPackets };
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
    return {
      ok: true,
      deviceCount: targets.length,
      spokenSentences: results.reduce((a, r) => a + r.spokenSentences, 0),
      sentPackets: results.reduce((a, r) => a + r.sentPackets, 0),
    };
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
        if (supportsStackChanFrames(dev)) {
          dev.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_AVATAR, { emotion: String(emotion) }));
        }
      }
      if (hasMotion && supportsStackChanFrames(dev)) {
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
      if (targets.length > 0 && supportsStackChanFrames(targets[0])) {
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
          executionMode: cb?.toolPolicy === 'full_with_approval' ? 'hitl' : 'readonly',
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
    stopDeviceVad(device);
    device.listening = false;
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
    const inlineText = String(msg?.text || '').trim();
    if (!device.listening && device.audioChunks.length === 0 && !inlineText) {
      return;
    }
    stopDeviceVad(device);
    device.listening = false;
    if (captureCameraOnListen && supportsStackChanFrames(device)) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.OFF_CAMERA));
    }

    const vadReason = String(msg?.vadReason || 'manual');
    device.lastVadReason = vadReason;
    lastDiagnostics.lastVadReason = vadReason;

    const rawChunks = device.audioChunks;
    device.audioChunks = [];
    device.audioBytes = 0;

    if (vadReason === 'no_speech' && !inlineText) {
      if (device.conn.readyState === 'open') {
        device.conn.sendJson(buildEmotionMessage('neutral'));
      }
      return;
    }

    device.activeTurnAbort?.abort(new Error('Superseded by new turn'));
    const abortController = new AbortController();
    device.activeTurnAbort = abortController;
    device.activeTurnSessionId = '';

    try {
      let transcript = inlineText;
      if (!transcript && rawChunks.length > 0 && speechProvider?.configured) {
        try {
          const { wav, contentType } = await prepareUplinkWav(rawChunks, device, { codec: audioCodec, logger });
          if (wav.length > 0) {
            lastDiagnostics.lastSttBytes = wav.length;
            transcript = String((await speechProvider.transcribe(wav, { contentType }))?.text || '').trim();
            lastDiagnostics.lastSttText = transcript.slice(0, 200);
            lastDiagnostics.lastSttAt = new Date().toISOString();
          }
        } catch (err) {
          if (abortController.signal.aborted) return;
          lastDiagnostics.lastError = String(err?.message || err).slice(0, 200);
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

      if (activePipelineMode === 'stt_only') {
        device.conn.sendJson(buildEmotionMessage('neutral'));
        return;
      }

      if (activePipelineMode === 'echo') {
        const echoText = `听到你说：${transcript}`;
        stage.updateSubtitle({
          author: 'StackChan (Echo)',
          text: echoText,
          emotion: 'happy',
          session: sessionRouter.getActiveSession(),
        });
        await speakToDevice(device, echoText, { emotion: 'happy', signal: abortController.signal });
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
        executionMode: cb?.toolPolicy === 'full_with_approval' ? 'hitl' : 'readonly',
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
      device.protocolVersion = msg.version;
      if (msg.version === 1 && device.conn.url?.pathname !== '/stackChan/ws') {
        device.usesStackChanFrames = false;
      }
      if (ap?.format) device.audioFormat = String(ap.format).trim().toLowerCase();
      if (Number.isFinite(Number(ap?.sample_rate))) device.audioSampleRate = Number(ap.sample_rate);
      if (Number.isFinite(Number(ap?.channels))) device.audioChannels = Number(ap.channels);
      if (Number.isFinite(Number(ap?.frame_duration))) device.audioFrameDurationMs = Number(ap.frame_duration);
      device.conn.sendJson(buildHelloReply({
        sessionId: sessionRouter.getActiveSession().sessionId || 'unbound',
        version: msg.version,
        audioParams: {
          format: device.audioFormat || 'opus',
          sample_rate: device.audioSampleRate || 16000,
          channels: device.audioChannels || 1,
          frame_duration: device.audioFrameDurationMs || 60,
        },
      }));
    } else if (msg.type === 'session' && msg.action === 'bind') {
      const bound = sessionRouter.bindSession(msg.sessionId || msg.alias || '', {
        alias: msg.sessionId && msg.alias ? msg.alias : '',
        reason: 'device',
      });
      device.conn.sendJson({
        type: 'session',
        ok: bound.ok,
        sessionId: bound.sessionId || '',
        alias: bound.alias || '',
        ...(bound.error ? { error: bound.error } : {}),
      });
    } else if (msg.type === 'listen' && msg.state === 'start') {
      if (device.activeTurnAbort) void abortDeviceTurn(device);
      stopDeviceVad(device);
      device.mode = msg.mode || device.mode;
      device.audioChunks = [];
      device.audioBytes = 0;
      device.listening = true;
      device.conn.sendJson(buildEmotionMessage('listening'));
      if (captureCameraOnListen && supportsStackChanFrames(device)) {
        device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
      }
      if (device.mode === 'auto') {
        device.vad = createAutoListenVad({
          device,
          audioCodec,
          ...(vad && typeof vad === 'object' ? vad : {}),
          logger,
          onSpeechEnd: (reason) => {
            if (!device.listening) return;
            void handleListenStop(device, { type: 'listen', state: 'stop', vadReason: reason });
          },
        });
        device.vad.start();
      }
    } else if (msg.type === 'listen' && msg.state === 'stop') {
      void handleListenStop(device, msg);
    } else if (msg.type === 'abort') {
      void abortDeviceTurn(device);
    }
  }

  function handleDeviceBinary(device, buf) {
    device.lastSeenAt = new Date().toISOString();
    const decoded = device.usesStackChanFrames === false ? null : decodeStackChanFrame(buf);
    if (!decoded) {
      device.usesStackChanFrames = false;
      if (device.listening && device.audioBytes + buf.length <= maxAudioBytesPerUtterance) {
        device.audioChunks.push(Buffer.from(buf));
        device.audioBytes += buf.length;
        device.uplinkFrames = (device.uplinkFrames || 0) + 1;
        device.vad?.onFrame();
      }
      return;
    }
    device.usesStackChanFrames = true;
    if (decoded.msgType === STACKCHAN_MSG.OPUS) {
      if (device.listening && device.audioBytes + decoded.payload.length <= maxAudioBytesPerUtterance) {
        device.audioChunks.push(Buffer.from(decoded.payload));
        device.audioBytes += decoded.payload.length;
        device.uplinkFrames = (device.uplinkFrames || 0) + 1;
        device.vad?.onFrame();
      }
    } else if (decoded.msgType === STACKCHAN_MSG.JPEG) {
      visionBuffer.push(decoded.payload, { deviceId: device.id });
    } else if (decoded.msgType === STACKCHAN_MSG.PING) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.PONG));
    }
  }

  const checkStageAuth = (req, url) => checkStageRequestAuth(req, url, { controlToken: cleanControlToken, deviceToken: cleanDeviceToken });
  const checkControlAuth = (req, res) => checkControlRequestAuth(req, res, { controlToken: cleanControlToken });

  const handleHttpRequest = createGatewayHttpHandler({
    getStatus,
    getPipelineMode,
    setPipelineMode,
    pipelineModes: PIPELINE_MODES,
    sessionRouter,
    werewolf,
    unbindWerewolf,
    stage,
    speak,
    setSpeechProvider,
    capturePhoto,
    emoteMove,
    checkStageAuth,
    checkControlAuth,
    otaConfig: {
      otaToken: cleanOtaToken,
      allowedMacSet,
      publicBaseUrl: cleanPublicBaseUrl,
      lanUrl,
      host,
      port,
      deviceToken: cleanDeviceToken,
      version,
      firmwareVersion,
      firmwareUrl,
      firmwareForce,
    },
  });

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
    const device = {
      id,
      conn,
      mode: 'manual',
      protocolVersion: null,
      usesStackChanFrames: conn.url.pathname === '/stackChan/ws' ? true : null,
      audioFormat: '',
      audioSampleRate: 16000,
      audioChannels: 1,
      audioFrameDurationMs: 60,
      listening: false,
      audioChunks: [],
      audioBytes: 0,
      uplinkFrames: 0,
      downlinkPackets: 0,
      lastVadReason: '',
      vad: null,
      activeTurnAbort: null,
      activeTurnSessionId: '',
      lastSeenAt: new Date().toISOString(),
    };
    devices.set(id, device);
    conn.on('text', (text) => handleDeviceText(device, text));
    conn.on('binary', (buf) => handleDeviceBinary(device, buf));
    conn.on('close', () => {
      stopDeviceVad(device);
      device.listening = false;
      device.activeTurnAbort?.abort(new Error('Device disconnected'));
      if (devices.get(id) === device) devices.delete(id);
    });
  });

  const start = () => new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => { httpServer.off('error', reject); resolve(httpServer.address()); });
  });

  const stop = () => new Promise((resolve) => {
    for (const dev of devices.values()) stopDeviceVad(dev);
    unbindWerewolf();
    stage.close();
    wss.close();
    if (!httpServer.listening) return resolve();
    httpServer.close(() => resolve());
  });

  return {
    start, stop, getStatus, getSpeechProvider, setSpeechProvider, getPipelineMode, setPipelineMode, bindSession, bindCompute,
    speak, capturePhoto, emoteMove, bindWerewolf: werewolf.bindGame, unbindWerewolf,
    stepWerewolf: werewolf.stepNow, getWerewolfState: werewolf.getState,
    stageShow: stage.show, stageControl: stage.control, getStageState: stage.getState,
    address: () => httpServer.address(), handleHttpRequest, httpServer,
  };
}
