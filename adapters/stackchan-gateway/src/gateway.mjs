import http from 'node:http';
import { createWebSocketServer } from './wsServer.mjs';
import { STACKCHAN_MSG, encodeStackChanFrame, decodeStackChanFrame, parseXiaozhiJson, buildHelloReply, buildTtsState, buildSttMessage, buildEmotionMessage } from './protocol.mjs';
import { createVisionRingBuffer } from './visionBuffer.mjs';
import { createSessionRouter } from './sessionRouter.mjs';
import { createSpeechProvider, parseSpeechVoiceCommand } from './speech.mjs';
import { createHubClient } from './hubClient.mjs';
import { createWerewolfClient } from './werewolfClient.mjs';
import { createWerewolfController, formatWerewolfSubtitlePrefix, buildWerewolfHudPayload } from './werewolfBridge.mjs';
import { createStageHub, parseStageVoiceControl } from './stageHub.mjs';
import { prepareUplinkWav } from './audioCodec.mjs';
import { speakToDevice as deliverSpeechToDevice, createHardwareController } from './deviceSpeaker.mjs';
import { createSpeakerGazeController } from './speakerGaze.mjs';
import { createStreamingAsrManager } from './streamingAsr.mjs';
import { createAsrTelemetryStore, recordGatewayAsrTurn } from './asrTelemetry.mjs';
import { createE2eTelemetryStore, recordGatewayE2eTurn } from './e2eTelemetry.mjs';
import { createLogRingBuffer } from './logRing.mjs';
import { createSpeakerProfileStore, DEFAULT_VOICEPRINT_MIN_SCORE } from './speakerProfile.mjs';
import { createOnnxVoiceprintExtractor } from './onnxVoiceprint.mjs';
import { createAudioFrontendFromOptions, createHighpassState } from './audioFrontend.mjs';
import { createLanPresenceProbe } from './lanPresence.mjs';
import { buildVoiceTurnPrompt, runStreamingTurnReply } from './streamingSpeaker.mjs';
import { createAutoListenVad } from './vad.mjs';
import { createAudioFocusManager, AUDIO_CHANNELS } from './audioFocus.mjs';
import { getVoiceCommandCatalog, parseLayer1VoiceCommand, executeLayer1VoiceCommand, dispatchTurnWithPhaseFollow, maybeAutoRolloverAfterTurn } from './voiceCommands.mjs';
import { parseAllowedMacSet, checkStageRequestAuth, checkDeviceWsAuth, checkControlRequestAuth, createGatewayHttpHandler, createRelayHandoffController } from './httpHelpers.mjs';
import { PIPELINE_MODES, normalizePipelineMode, extractRequestedPipelineMode, createPipelineModeController } from './pipelineMode.mjs';

export { PIPELINE_MODES };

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
    version = '0.1.0', firmwareVersion = '', firmwareUrl = '', firmwareForce = false, getCachedFirmware = null, audioCodec = null,
    voicePromptHint = true,
    pipelineMode = 'agent', vad = null, downlinkPacing = true, downlinkPrebufferFrames = 3, handoffPostTurnDelayMs = 800,
    updateStatus = null, getUpdateStatus = null, logger: baseLogger = console,
  } = options;
  const logRing = createLogRingBuffer({ baseLogger }), logger = logRing.logger;

  const cleanDeviceToken = String(deviceToken || '').trim();
  const cleanControlToken = String(controlToken || '').trim();
  const cleanOtaToken = String(otaToken || '').trim();
  const cleanPublicBaseUrl = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  const allowedMacSet = parseAllowedMacSet(allowedDeviceMacs);
  const stage = stageHub || createStageHub({ mediaDir: stageMediaDir });
  const devices = new Map();
  const audioFocus = createAudioFocusManager({
    onPreempt: () => { for (const dev of devices.values()) if (dev.conn?.readyState === 'open') dev.conn.sendJson(buildTtsState('stop')); },
    logger,
  });
  const releaseDialogFocus = (device, reason = 'done') => { device?.dialogFocus?.release(reason); if (device) device.dialogFocus = null; };
  let lastHardwareSeenAt = '';
  const {
    getPipelineMode,
    setPipelineMode,
    getDevicePipelineMode,
    setDevicePipelineMode,
  } = createPipelineModeController({ initialMode: pipelineMode, devices });
  const lastDiagnostics = {
    lastSttText: '', lastSttAt: null, lastSttBytes: 0, lastTtsPackets: 0,
    lastTtsAt: null, lastVadReason: '', lastVadRms: null, peakVadRms: null,
    lastVadMethod: '', lastDenoiseMs: null, lastError: '',
  };
  const telemetry = { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, lastTurn: null };

  const supportsStackChanFrames = (device) => device?.usesStackChanFrames !== false;
  const stopDeviceVad = (device) => { if (device?.vad) { device.vad.stop(); device.vad = null; } };
  const audioFrontend = createAudioFrontendFromOptions(options, process.env, logger);
  const asrTelemetry = options.asrTelemetry || createAsrTelemetryStore({ logFile: options.asrTelemetryFile ?? process.env.STACKCHAN_ASR_TELEMETRY_FILE ?? '', logger });
  const e2eTelemetry = options.e2eTelemetry || createE2eTelemetryStore({ logFile: options.e2eTelemetryFile ?? process.env.STACKCHAN_E2E_TELEMETRY_FILE ?? '', logger });
  const streamingAsr = createStreamingAsrManager({ speechProvider, audioCodec, preprocessPcm16: audioFrontend.preprocessChunkPcm16, createChunkPreprocessState: createHighpassState, volcengineConfig: options.volcengineAsr || null, enabled: options.streamingAsr ?? (process.env.STACKCHAN_STREAMING_ASR !== 'false'), logger });
  const lanPresence = createLanPresenceProbe({ getConnectedCount: () => devices.size, onChange: (st) => stage.updateHardwareStatus?.({ connected: devices.size > 0, reachable: st.hardwareReachable, lastSeenAt: lastHardwareSeenAt }), enabled: options.lanPresenceProbe ?? (process.env.STACKCHAN_LAN_PROBE !== 'false'), logger });
  const onnxVp = createOnnxVoiceprintExtractor({ modelPath: options.voiceprintModelPath ?? process.env.STACKCHAN_VOICEPRINT_MODEL, enabled: options.onnxVoiceprint ?? (process.env.STACKCHAN_ONNX_VOICEPRINT !== 'false'), logger });
  const speakerProfiles = createSpeakerProfileStore({ storePath: options.voiceprintStorePath ?? process.env.STACKCHAN_VOICEPRINT_PATH ?? '', gatePolicy: options.speakerGate ?? process.env.STACKCHAN_SPEAKER_GATE, minScore: onnxVp.available ? onnxVp.minScore : DEFAULT_VOICEPRINT_MIN_SCORE, externalExtractor: onnxVp.available ? onnxVp.extract : null, backend: onnxVp.backend, logger });
  const abortDeviceAsr = (device) => { device?.asrSession?.abort?.(); if (device) device.asrSession = null; };
  const startDeviceAsr = (device) => {
    abortDeviceAsr(device);
    if (streamingAsr.isAvailable()) device.asrSession = streamingAsr.startSession(device, { onPartial: (t) => stage.updateSubtitle({ author: '我 (识别中)', text: t, emotion: 'listening', session: sessionRouter.getActiveSession() }) });
  };

  function startAutoVad(device) {
    stopDeviceVad(device);
    const vadHpState = createHighpassState();
    device.vad = createAutoListenVad({
      device, audioCodec, speechDetector: audioFrontend.createVadSession(),
      preprocessPcm16: (pcm, opts) => audioFrontend.preprocessChunkPcm16(pcm, { ...opts, state: vadHpState }),
      ...(vad && typeof vad === 'object' ? vad : {}), keepListeningOnNoSpeech: true, logger,
      onWindowMetrics: ({ rms, method }) => {
        if (method) lastDiagnostics.lastVadMethod = String(method);
        if (typeof rms === 'number' && Number.isFinite(rms)) {
          const rounded = Math.round(rms * 10) / 10;
          lastDiagnostics.lastVadRms = rounded;
          if (lastDiagnostics.peakVadRms === null || rounded > lastDiagnostics.peakVadRms) lastDiagnostics.peakVadRms = rounded;
        }
      },
      onNoSpeech: () => { device.lastVadReason = 'no_speech'; lastDiagnostics.lastVadReason = 'no_speech'; },
      onSpeechEnd: (reason) => { if (device.listening) void handleListenStop(device, { type: 'listen', state: 'stop', vadReason: reason }); },
    });
    device.vad.start();
  }

  function resumeAutoListening(device) {
    if (device.mode !== 'auto' || device.conn.readyState !== 'open' || device.listening) return;
    device.audioChunks = [];
    device.audioBytes = 0;
    device.listening = true;
    hardwareCtrl.setFeedbackState(device, 'listening');
    if (captureCameraOnListen && supportsStackChanFrames(device)) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
    }
    startDeviceAsr(device);
    startAutoVad(device);
  }

  function selectTargetDevices(deviceId = '') {
    if (!deviceId) return Array.from(devices.values());
    const dev = devices.get(String(deviceId));
    return dev ? [dev] : [];
  }

  const getSpeechProvider = () => (typeof speechProvider?.getProvider === 'function' ? speechProvider.getProvider() : '');
  const getAsrProvider = () => (typeof speechProvider?.getAsrProvider === 'function' ? speechProvider.getAsrProvider() : getSpeechProvider());
  const getTtsProvider = () => (typeof speechProvider?.getTtsProvider === 'function' ? speechProvider.getTtsProvider() : getSpeechProvider());
  const getSpeechVoice = () => (typeof speechProvider?.getVoice === 'function' ? speechProvider.getVoice() : '');
  const setSpeechProvider = (provider, opts = {}) => (typeof speechProvider?.setProvider === 'function' ? speechProvider.setProvider(provider, opts) : { ok: false, error: 'Current speech provider does not support runtime switching.' });

  function getStatus() {
    return {
      ok: true,
      pipelineMode: getPipelineMode(),
      connectedDevices: Array.from(devices.values()).map((d) => ({
        deviceId: d.id, mode: d.mode, pipelineMode: getDevicePipelineMode(d), pipelineModeOverride: d.pipelineModeOverride || null,
        listening: d.listening, protocolVersion: d.protocolVersion ?? null, usesStackChanFrames: d.usesStackChanFrames ?? null,
        audioFormat: d.audioFormat || '', audioSampleRate: d.audioSampleRate || 16000, audioFrameDurationMs: d.audioFrameDurationMs || 60,
        uplinkFrames: d.uplinkFrames || 0, downlinkPackets: d.downlinkPackets || 0, lastVadReason: d.lastVadReason || '', lastSeenAt: d.lastSeenAt,
      })),
      lastHardwareSeenAt: lastHardwareSeenAt || '',
      ...lanPresence.getState(),
      activeSession: sessionRouter.getActiveSession(),
      computeBinding: typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null,
      visionStats: visionBuffer.stats(),
      speechConfigured: Boolean(speechProvider?.configured), speechProvider: getSpeechProvider(), asrProvider: getAsrProvider(), ttsProvider: getTtsProvider(), speechVoice: getSpeechVoice(), volume: getVolume(),
      audioFrontend: audioFrontend.getStatus(),
      voiceCommands: getVoiceCommandCatalog(),
      lastDiagnostics: { ...lastDiagnostics }, telemetry: { ...telemetry, lastTurn: telemetry.lastTurn ? { ...telemetry.lastTurn } : null }, asrTelemetry: asrTelemetry.getSummary(), e2eTelemetry: e2eTelemetry.getSummary(),
      werewolf: werewolf.getState(),
      stage: stage.getState(),
      cachedFirmware: (() => { const c = typeof getCachedFirmware === 'function' ? getCachedFirmware() : null; return c ? { version: c.version, sha256: c.sha256, size: c.size } : null; })(),
      relayRouting: relayHandoff.getState(),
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

  const visionBase = cleanPublicBaseUrl || lanUrl;
  const visionUrl = visionBase ? `${visionBase.replace(/\/+$/, '')}/vision/explain` : '';
  const hardwareCtrl = createHardwareController({ initialVolume: options.initialVolume ?? process.env.STACKCHAN_SPEAKER_VOLUME, devices, visionUrl, visionToken: cleanDeviceToken });
  const autoVisualGaze = options.visualGazeTracking !== undefined ? options.visualGazeTracking === true : process.env.STACKCHAN_VISUAL_GAZE === 'true';
  const speakerGaze = createSpeakerGazeController({
    moveHead: (args) => hardwareCtrl.moveHead({ ...args, fromGaze: true }), requestMcpPhoto: hardwareCtrl.requestMcpPhoto,
    waitForFrame: (since, opts) => visionBuffer.waitForFrame(since, opts),
    enabled: options.autoGaze ?? (process.env.STACKCHAN_AUTO_GAZE !== 'false'), visualTrackingEnabled: options.visualGazeTracking ?? (process.env.STACKCHAN_VISUAL_GAZE !== 'false'),
    defaultPitch: options.gazePitch ?? process.env.STACKCHAN_GAZE_PITCH, idlePitch: options.gazeIdlePitch ?? process.env.STACKCHAN_GAZE_IDLE_PITCH, logger,
  });
  hardwareCtrl.setGazeController(speakerGaze);
  const { getVolume, setVolume, moveHead, setLed } = hardwareCtrl;

  function speakToDevice(device, text, opts = {}) {
    if (device._speakingNow) telemetry.overlaps += 1;
    const run = async () => {
      if (opts?.signal?.aborted) return { spokenSentences: 0, sentPackets: 0 };
      device._speakingNow = true;
      const prevErr = lastDiagnostics.lastError;
      try {
        const res = await deliverSpeechToDevice(device, text, { ...opts, volume: getVolume(), speechProvider, audioCodec, downlinkPacing, downlinkPrebufferFrames, hardwareCtrl, lastDiagnostics, logger });
        if (lastDiagnostics.lastError && lastDiagnostics.lastError !== prevErr) telemetry.ttsErrors += 1;
        return res;
      } catch (err) { telemetry.ttsErrors += 1; throw err; } finally { device._speakingNow = false; }
    };
    const next = (device._speakChain || Promise.resolve()).catch(() => {}).then(run);
    device._speakChain = next.catch(() => {});
    return next;
  }

  async function speak({ text = '', emotion = 'neutral', style = '', voice = '', audio = null, pan = null, postState = '', subtitlePrefix = '', deviceId = '', skipStageSubtitle = false, signal = null } = {}) {
    const cleanText = String(text || '').trim();
    const hasPreAudio = Boolean((Buffer.isBuffer(audio) || audio instanceof Uint8Array) && audio.length > 0);
    if (!cleanText && !hasPreAudio) return { ok: false, error: 'text is required' };
    const targets = selectTargetDevices(deviceId);
    if (targets.length === 0) return { ok: false, error: deviceId ? `Device not connected: ${deviceId}` : 'No connected StackChan devices' };
    if (!skipStageSubtitle && cleanText) {
      clearStaleWerewolfUi();
      stage.updateSubtitle({ author: 'StackChan', text: cleanText, emotion: emotion || 'neutral', session: sessionRouter.getActiveSession() });
    }
    const results = await Promise.all(targets.map((d) => speakToDevice(d, cleanText, { emotion, style, voice, audio, pan, postState, subtitlePrefix, signal })));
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
      if (hasMotion) {
        if (dev.mcpSupported) {
          speakerGaze.applyStatePosture(dev, 'speaking', { pan, tilt, force: true });
        } else if (supportsStackChanFrames(dev)) {
          const motion = { ...(pan !== null && pan !== undefined ? { pan: Number(pan) } : {}), ...(tilt !== null && tilt !== undefined ? { tilt: Number(tilt) } : {}) };
          dev.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_MOTION, motion));
        }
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
  let werewolfFocusHandle = null;
  const syncWerewolfHud = (game, opts = {}) => hardwareCtrl.setWerewolfHud(buildWerewolfHudPayload(game, opts));
  const clearWerewolfUi = () => { werewolfFocusHandle?.release('unbind'); werewolfFocusHandle = null; latestStageWerewolfGame = null; stage.updateWerewolf(null); syncWerewolfHud(null, { active: false }); };
  const clearStaleWerewolfUi = () => { if (werewolf.isActive() && werewolf.getState()?.phase === 'finished') unbindWerewolf(); else if (!werewolf.isActive() && stage.getState().kind === 'werewolf') clearWerewolfUi(); };
  const syncStageWerewolf = (game) => {
    if (game?.gameId) { latestStageWerewolfGame = game; stage.updateWerewolf(game); syncWerewolfHud(game); }
    return game;
  };
  const stageAwareWerewolfClient = {
    ...resolvedWerewolfClient,
    async getGame(gameId, opts) { return syncStageWerewolf(await resolvedWerewolfClient.getGame(gameId, opts)); },
    async stepGame(gameId, opts) { const res = await resolvedWerewolfClient.stepGame(gameId, opts); syncStageWerewolf(res?.game); return res; },
    async submitHumanAction(gameId, payload, opts) { const res = await resolvedWerewolfClient.submitHumanAction(gameId, payload, opts); syncStageWerewolf(res?.game); return res; },
    ...(typeof resolvedWerewolfClient.requestGameReview === 'function' ? { requestGameReview: (gameId, opts) => resolvedWerewolfClient.requestGameReview(gameId, opts) } : {}),
  };

  const werewolf = createWerewolfController({
    werewolfClient: stageAwareWerewolfClient,
    speakItem: ({ text, voice, emotion, pan, audio, postState = '', subtitlePrefix = '', item, signal = null }) => {
      const resolvedPrefix = subtitlePrefix || formatWerewolfSubtitlePrefix(item);
      const stageAuthor = item?.seatNumber && item?.model ? `${item.seatNumber}号 · ${item.model}` : (item?.author || '裁判');
      if (text) {
        if (latestStageWerewolfGame) {
          stage.updateWerewolf(latestStageWerewolfGame, { speakingSeatNumber: item?.seatNumber || 0, speakingAuthor: stageAuthor, subtitle: text, emotion: emotion || 'neutral' });
          syncWerewolfHud(latestStageWerewolfGame, { speakingSeatNumber: item?.seatNumber || 0, speaker: stageAuthor, subtitle: text });
        } else {
          stage.updateSubtitle({ author: stageAuthor, text, emotion: emotion || 'neutral', seatNumber: item?.seatNumber || 0 });
        }
      }
      return speak({ text, voice, emotion, pan, audio, postState, subtitlePrefix: resolvedPrefix, skipStageSubtitle: true, signal });
    },
    emoteMove,
    onStateChange: (state) => { for (const dev of devices.values()) hardwareCtrl.setFeedbackState(dev, state); },
    getFocusSignal: () => audioFocus.getActiveSignal(AUDIO_CHANNELS.CONTENT),
    pollIntervalMs: werewolfPollIntervalMs,
    logger,
  });

  async function bindWerewolf(gameId, opts = {}) {
    for (const dev of devices.values()) {
      if (dev.activeTurnAbort) { dev.activeTurnAbort.abort(new Error('Superseded by Werewolf narration')); dev.activeTurnAbort = null; hardwareCtrl.stopPulse(dev); }
      releaseDialogFocus(dev, 'superseded');
    }
    const res = await werewolf.bindGame(gameId, opts);
    if (!res?.ok) { if (!werewolf.isActive()) clearWerewolfUi(); return res; }
    if (!res.alreadyBound || !werewolfFocusHandle) {
      werewolfFocusHandle = audioFocus.acquire(AUDIO_CHANNELS.CONTENT, {
        owner: 'werewolf',
        onFocusChange: (focus, meta) => werewolf.setFocusPaused(focus !== 'foreground', { userPaused: Boolean(meta?.userPaused) }),
        onSkip: () => werewolf.skipCurrent(),
      });
      werewolf.setFocusPaused(werewolfFocusHandle.getFocus() !== 'foreground');
    }
    return res;
  }

  function unbindWerewolf() {
    const res = werewolf.unbindGame();
    clearWerewolfUi(); relayHandoff.schedulePostTurn('werewolf_end');
    return res;
  }

  async function capturePhoto({ seconds = 15, maxFrames = maxKeyframesPerTurn, question = '', prompt = '', sessionId = '', uploadToHub = false, deviceId = '', timeoutMs = 12_000 } = {}) {
    let frames = [], triggeredDeviceCapture = false;
    const targets = selectTargetDevices(deviceId);
    if (targets.length > 0 && targets[0].mcpSupported) {
      const startedAt = Date.now();
      triggeredDeviceCapture = hardwareCtrl.requestMcpPhoto(targets[0], question || prompt);
      if (triggeredDeviceCapture) frames = await visionBuffer.waitForFrame(startedAt, { seconds, maxFrames, timeoutMs });
    }
    if (frames.length === 0) frames = visionBuffer.sampleFrames({ seconds, maxFrames });
    if (frames.length === 0 && targets.length > 0 && !targets[0].mcpSupported && supportsStackChanFrames(targets[0])) {
      const startedAt = Date.now();
      triggeredDeviceCapture = true;
      targets[0].conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.AIMED_TAKE_PHOTO));
      frames = await visionBuffer.waitForFrame(startedAt, { seconds, maxFrames, timeoutMs: Math.min(timeoutMs, 3000) });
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

  async function abortDeviceTurn(device, { setIdle = true } = {}) {
    stopDeviceVad(device);
    abortDeviceAsr(device);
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
      if (setIdle && !device.listening && !device.activeTurnAbort) { hardwareCtrl.setFeedbackState(device, 'idle'); relayHandoff.schedulePostTurn('abort'); }
    } else if (!device.activeTurnAbort) hardwareCtrl.stopPulse(device);
  }

  async function handleListenStop(device, msg) {
    const inlineText = String(msg?.text || '').trim();
    if (!device.listening && device.audioChunks.length === 0 && !inlineText) {
      abortDeviceAsr(device);
      releaseDialogFocus(device, 'empty');
      return;
    }
    stopDeviceVad(device);
    const asrSession = device.asrSession; device.asrSession = null; device.listening = false;
    if (captureCameraOnListen && supportsStackChanFrames(device)) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.OFF_CAMERA));
    }

    const explicitStop = !msg?.vadReason;
    const vadReason = String(msg?.vadReason || 'manual');
    device.lastVadReason = vadReason;
    lastDiagnostics.lastVadReason = vadReason;

    const rawChunks = device.audioChunks;
    device.audioChunks = [];
    device.audioBytes = 0;

    if (vadReason === 'no_speech' && !inlineText) {
      asrSession?.abort?.();
      if (device.mode === 'auto' && !explicitStop && device.conn.readyState === 'open') {
        resumeAutoListening(device);
        return;
      }
      if (device.conn.readyState === 'open') hardwareCtrl.setFeedbackState(device, 'idle');
      releaseDialogFocus(device, 'no_speech'); relayHandoff.schedulePostTurn('no_speech');
      return;
    }

    device.activeTurnAbort?.abort(new Error('Superseded by new turn'));
    const abortController = new AbortController();
    device.activeTurnAbort = abortController;
    device.activeTurnSessionId = '';
    hardwareCtrl.setFeedbackState(device, 'thinking');

    const turnStartedAt = Date.now();
    let sttMs = 0, wavLen = 0, uplinkWav = null, speakerMatch = null, asrTurnSummary = null;
    try {
      let transcript = inlineText;
      let sttResult = null;
      if (!transcript && rawChunks.length > 0 && (speechProvider?.configured || asrSession)) {
        try {
          const preprocessPcm16 = (pcm, opts) => { const res = audioFrontend.processUtterancePcm16(pcm, opts); lastDiagnostics.lastDenoiseMs = res.latencyMs; return res.pcm; };
          const { wav, contentType } = await prepareUplinkWav(rawChunks, device, { codec: audioCodec, preprocessPcm16, logger });
          uplinkWav = wav;
          if (wav.length > 0) {
            wavLen = wav.length;
            lastDiagnostics.lastSttBytes = wavLen;
            const sttStart = Date.now();
            const [streamRes, idRes] = await Promise.all([
              asrSession ? asrSession.finish().catch(() => null) : Promise.resolve(null),
              speakerProfiles.identify(wav).catch(() => null),
            ]);
            speakerMatch = idRes;
            const streamOk = Boolean(streamRes?.ok && String(streamRes.text || '').trim());
            const usedFallback = Boolean(asrSession && !streamOk && speechProvider?.configured);
            sttResult = streamOk ? streamRes : (speechProvider?.configured ? await speechProvider.transcribe(wav, { contentType }) : null);
            transcript = String(sttResult?.text || '').trim();
            sttMs = Date.now() - sttStart;
            asrTurnSummary = recordGatewayAsrTurn(asrTelemetry, { streamRes, sttResult, usedFallback, sttMs, wavLen, transcript, speechProvider, vadMethod: lastDiagnostics.lastVadMethod, denoiseMs: lastDiagnostics.lastDenoiseMs });
            lastDiagnostics.lastSttText = transcript.slice(0, 200);
            lastDiagnostics.lastSttAt = new Date().toISOString();
          } else asrSession?.abort?.();
        } catch (err) {
          asrSession?.abort?.();
          if (abortController.signal.aborted) return;
          telemetry.sttErrors += 1;
          recordGatewayAsrTurn(asrTelemetry, { sttMs: Date.now() - turnStartedAt, wavLen, speechProvider, vadMethod: lastDiagnostics.lastVadMethod, denoiseMs: lastDiagnostics.lastDenoiseMs, error: err });
          lastDiagnostics.lastError = String(err?.message || err).slice(0, 200);
          logger.warn?.(`[stackchan-gateway] STT failed: ${err?.message || err}`);
          await speakToDevice(device, '语音识别失败，请再试一次。', { emotion: 'sad', signal: abortController.signal });
          return;
        }
      } else asrSession?.abort?.();
      if (abortController.signal.aborted) return;

      device.conn.sendJson(buildSttMessage(transcript));
      if (!transcript) {
        if (device.mode === 'auto' && !explicitStop && device.conn.readyState === 'open') {
          resumeAutoListening(device);
          return;
        }
        hardwareCtrl.setFeedbackState(device, 'idle');
        return;
      }

      const effectivePipelineMode = getDevicePipelineMode(device);

      if (effectivePipelineMode === 'stt_only') {
        hardwareCtrl.setFeedbackState(device, 'idle');
        return;
      }

      if (effectivePipelineMode === 'echo') {
        const echoText = `听到你说：${transcript}`;
        if (!device.pipelineModeOverride) {
          clearStaleWerewolfUi();
          stage.updateSubtitle({ author: 'StackChan (Echo)', text: echoText, emotion: 'happy', session: sessionRouter.getActiveSession() });
        }
        await speakToDevice(device, echoText, { emotion: 'happy', signal: abortController.signal });
        return;
      }

      const layer1Cmd = parseLayer1VoiceCommand(transcript, { sessionRouter, parseSpeechVoiceCommand, parseStageVoiceControl });
      if (speakerMatch?.shouldDrop && !(layer1Cmd.matched && layer1Cmd.type === 'voiceprint')) {
        if (device.mode === 'auto' && !explicitStop && device.conn.readyState === 'open') resumeAutoListening(device);
        else hardwareCtrl.setFeedbackState(device, 'idle');
        return;
      }

      if (werewolf.isActive() && (werewolf.getState().isHumanTurn || /^(?:退出|结束|停止|关闭)\s*(?:狼人杀|游戏|播报)/i.test(transcript))) {
        const wwRes = await werewolf.handleVoiceInput(transcript);
        if (wwRes?.unbound) clearWerewolfUi();
        return;
      }

      if (layer1Cmd.matched) {
        await executeLayer1VoiceCommand(layer1Cmd, {
          device, signal: abortController.signal, stage, werewolf, unbindWerewolf, audioFocus, sessionRouter, hubClient, speakerGaze, speakerProfiles, lastUplinkWav: uplinkWav,
          getSpeechProvider, getSpeechVoice, setSpeechProvider, getVolume, setVolume, speakToDevice, buildEmotionMessage,
          setIdle: () => hardwareCtrl.setFeedbackState(device, 'idle'),
        });
        return;
      }

      const resolved = await resolveTargetSession();
      if (!resolved.ok) {
        await speakToDevice(device, '请先绑定目标会话或算力节点', { emotion: 'neutral', signal: abortController.signal });
        return;
      }

      clearStaleWerewolfUi();
      hardwareCtrl.setFeedbackState(device, 'thinking');
      stage.updateSubtitle({ author: 'StackChan', text: '正在思考…', emotion: 'thinking', session: sessionRouter.getActiveSession() });
      const keyframes = visionBuffer.sampleFrames({ maxFrames: maxKeyframesPerTurn });
      const cb = typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null, agentDispatchAt = Date.now();
      const dispatched = await dispatchTurnWithPhaseFollow({
        sessionId: resolved.sessionId,
        keyframes,
        turnOpts: {
          prompt: buildVoiceTurnPrompt(transcript, { enabled: voicePromptHint, speakerCount: sttResult?.speakerCount || 0, formattedText: sttResult?.formattedText || '', speakerName: speakerMatch?.speakerName || '' }),
          executionMode: cb?.toolPolicy === 'full_with_approval' ? 'hitl' : 'readonly',
          ...(cb?.model ? { model: cb.model } : {}),
          ...(cb?.reasoningEffort ? { reasoningEffort: cb.reasoningEffort } : {}),
          ...(cb?.contextTier ? { contextTier: cb.contextTier } : {}),
        },
        hubClient,
        sessionRouter,
        device,
        signal: abortController.signal,
      });
      if (!dispatched || abortController.signal.aborted) return;
      const { reply, completed, metrics: turnMetrics } = await runStreamingTurnReply({
        hubClient, sessionId: dispatched.sessionId, turnId: dispatched.turnId, device, signal: abortController.signal,
        stage, sessionRouter, speakToDevice, speechProvider, audioCodec, volume: hardwareCtrl.getVolume(),
        downlinkPacing, downlinkPrebufferFrames, hardwareCtrl, lastDiagnostics, logger, agentDispatchAt,
      });
      telemetry.turns += 1;
      telemetry.lastTurn = recordGatewayE2eTurn(e2eTelemetry, { turnStartedAt, sttMs, wavLen, transcript, sttResult, asrTurnSummary, lastDiagnostics, computeBinding: cb, speechProvider, reply, completed, turnMetrics }).lastTurn;
      if (!completed) return;
      if (!abortController.signal.aborted && reply.rolloverRecommendation?.recommended) {
        await maybeAutoRolloverAfterTurn({ sessionId: dispatched.sessionId, rolloverRecommendation: reply.rolloverRecommendation, sessionRouter, hubClient, logger });
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        logger.warn?.(`[stackchan-gateway] turn error: ${err?.message || err}`);
        await speakToDevice(device, '处理请求时发生错误。', { emotion: 'sad' });
      }
    } finally {
      if (device.activeTurnAbort === abortController) {
        hardwareCtrl.stopPulse(device);
        device.activeTurnAbort = null;
        device.activeTurnSessionId = '';
        if (!device.listening) { releaseDialogFocus(device, 'turn_end'); relayHandoff.schedulePostTurn('post_turn'); }
      }
    }
  }

  function handleDeviceText(device, rawText) {
    device.lastSeenAt = new Date().toISOString();
    lastHardwareSeenAt = device.lastSeenAt;
    const msg = parseXiaozhiJson(rawText);
    if (!msg) return;

    if (msg.type === 'hello') {
      const ap = msg.audioParams;
      device.protocolVersion = msg.version;
      device.mcpSupported = Boolean(msg.features?.mcp);
      if (msg.version === 1 && device.conn.url?.pathname !== '/stackChan/ws') {
        device.usesStackChanFrames = false;
      }
      if (ap?.format) device.audioFormat = String(ap.format).trim().toLowerCase();
      if (Number.isFinite(Number(ap?.sample_rate))) device.audioSampleRate = Number(ap.sample_rate);
      if (Number.isFinite(Number(ap?.channels))) device.audioChannels = Number(ap.channels);
      if (Number.isFinite(Number(ap?.frame_duration))) device.audioFrameDurationMs = Number(ap.frame_duration);
      if (msg.pipelineMode) {
        const requestedMode = normalizePipelineMode(msg.pipelineMode);
        if (requestedMode) device.pipelineModeOverride = requestedMode;
      }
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
      if (device.mcpSupported) {
        const h = !visionUrl ? String(device.conn?.req?.headers?.host || '').trim() : '';
        const fb = h && !/^(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?$/i.test(h) ? `${String(device.conn?.req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https' ? 'https' : 'http'}://${h}/vision/explain` : '';
        hardwareCtrl.initMcp(device, fb); hardwareCtrl.syncDevice(device);
      }
      hardwareCtrl.setFeedbackState(device, 'idle');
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
      if (device.activeTurnAbort) void abortDeviceTurn(device, { setIdle: false });
      releaseDialogFocus(device, 'restart');
      device.dialogFocus = audioFocus.acquire(AUDIO_CHANNELS.DIALOG, { owner: device.id });
      stopDeviceVad(device);
      device.mode = msg.mode || device.mode;
      device.audioChunks = [];
      device.audioBytes = 0;
      device.listening = true;
      lastDiagnostics.peakVadRms = null;
      hardwareCtrl.setFeedbackState(device, 'listening');
      if (autoVisualGaze && device.mcpSupported && !werewolf.isActive()) void speakerGaze.trackSpeakerVisually(device);
      if (captureCameraOnListen && supportsStackChanFrames(device)) {
        device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
      }
      startDeviceAsr(device);
      if (device.mode === 'auto') startAutoVad(device);
    } else if (msg.type === 'listen' && msg.state === 'stop') {
      void handleListenStop(device, msg);
    } else if (msg.type === 'abort') {
      releaseDialogFocus(device, 'abort');
      if (audioFocus.getForeground()?.channel === AUDIO_CHANNELS.CONTENT) werewolf.interruptNarration();
      void abortDeviceTurn(device);
    }
  }

  function handleDeviceBinary(device, buf) {
    device.lastSeenAt = new Date().toISOString();
    const decoded = device.usesStackChanFrames === false ? null : decodeStackChanFrame(buf);
    if (!decoded) {
      device.usesStackChanFrames = false;
      if (device.listening && device.audioBytes + buf.length <= maxAudioBytesPerUtterance) {
        const copy = Buffer.from(buf);
        device.audioChunks.push(copy);
        device.audioBytes += copy.length;
        device.uplinkFrames = (device.uplinkFrames || 0) + 1;
        device.vad?.onFrame();
        device.asrSession?.pushChunk(copy);
      }
      return;
    }
    device.usesStackChanFrames = true;
    if (decoded.msgType === STACKCHAN_MSG.OPUS) {
      if (device.listening && device.audioBytes + decoded.payload.length <= maxAudioBytesPerUtterance) {
        const copy = Buffer.from(decoded.payload);
        device.audioChunks.push(copy);
        device.audioBytes += copy.length;
        device.uplinkFrames = (device.uplinkFrames || 0) + 1;
        device.vad?.onFrame();
        device.asrSession?.pushChunk(copy);
      }
    } else if (decoded.msgType === STACKCHAN_MSG.JPEG) {
      visionBuffer.push(decoded.payload, { deviceId: device.id });
    } else if (decoded.msgType === STACKCHAN_MSG.PING) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.PONG));
    }
  }

  const relayHandoff = createRelayHandoffController({ devices, rebootDevice: (d) => hardwareCtrl.rebootDevice(d), isBusy: () => werewolf.isActive(), postTurnDelayMs: handoffPostTurnDelayMs, logger });
  const checkStageAuth = (req, url) => checkStageRequestAuth(req, url, { controlToken: cleanControlToken, deviceToken: cleanDeviceToken, publicBaseUrl: cleanPublicBaseUrl });
  const checkControlAuth = (req, res) => checkControlRequestAuth(req, res, { controlToken: cleanControlToken });

  const stageShow = (opts) => { clearStaleWerewolfUi(); return stage.show(opts); };
  const stageControl = (opts) => { if (opts?.action === 'clear') clearStaleWerewolfUi(); return stage.control(opts); };
  const stageFacade = { ...stage, show: stageShow, control: stageControl };
  const handleHttpRequest = createGatewayHttpHandler({
    getStatus, getPipelineMode, setPipelineMode, setDevicePipelineMode, pipelineModes: PIPELINE_MODES,
    sessionRouter, werewolf, bindWerewolf, unbindWerewolf, stage: stageFacade, speak, setSpeechProvider,
    capturePhoto, emoteMove, moveHead, setLed, speakerProfiles, asrTelemetry, e2eTelemetry,
    onVisionUpload: (jpeg) => visionBuffer.push(jpeg, { deviceId: 'mcp-camera' }),
    checkStageAuth, checkControlAuth, stageAuthOpts: { controlToken: cleanControlToken, deviceToken: cleanDeviceToken, publicBaseUrl: cleanPublicBaseUrl },
    otaConfig: { otaToken: cleanOtaToken, allowedMacSet, publicBaseUrl: cleanPublicBaseUrl, lanUrl, host, port, deviceToken: cleanDeviceToken, version, firmwareVersion, firmwareUrl, firmwareForce, getCachedFirmware, getRelayRouting: relayHandoff.getState, onStandbyOtaRedirect: relayHandoff.clearPending, onOtaDownloadIdle: () => relayHandoff.schedulePostTurn('ota_download_end'), logger },
  });

  const httpServer = http.createServer((req, res) => { void handleHttpRequest(req, res); });

  const wss = createWebSocketServer({
    httpServer,
    pathMatcher: (p) => p === '/ws' || p === '/stackChan/ws' || p === '/stage/ws',
    authenticate: (req, url) => (
      url.pathname === '/stage/ws'
        ? (checkStageAuth(req, url) ? { authenticated: true, stage: true } : false)
        : checkDeviceWsAuth(req, url, { deviceToken: cleanDeviceToken, controlToken: cleanControlToken })
    ),
  });

  wss.on('connection', (conn) => {
    if (conn.url.pathname === '/stage/ws') {
      stage.attachClient(conn);
      conn.on('text', (raw) => {
        const msg = parseXiaozhiJson(raw);
        if (msg?.type === 'stage.human_action' && msg.text && werewolf.isActive()) {
          void werewolf.handleVoiceInput(String(msg.text)).then((res) => { if (res?.unbound) clearWerewolfUi(); });
        }
      });
      return;
    }
    const rawPipelineMode = extractRequestedPipelineMode(conn.url, conn.req);
    let pipelineModeOverride = null;
    if (rawPipelineMode) {
      const normalizedMode = normalizePipelineMode(rawPipelineMode);
      if (!normalizedMode) {
        conn.close(1008, `Invalid pipelineMode; expected one of: ${PIPELINE_MODES.join(', ')}`);
        return;
      }
      pipelineModeOverride = normalizedMode;
    }
    const id = String(conn.url.searchParams.get('deviceId') || conn.req.headers['x-device-id'] || '').trim() || conn.id;
    const device = {
      id, conn, mode: 'manual', pipelineModeOverride, protocolVersion: null,
      usesStackChanFrames: conn.url.pathname === '/stackChan/ws' ? true : null,
      audioFormat: '', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60,
      listening: false, audioChunks: [], audioBytes: 0, uplinkFrames: 0, downlinkPackets: 0,
      lastVadReason: '', vad: null, asrSession: null, dialogFocus: null, activeTurnAbort: null, activeTurnSessionId: '',
      lastSeenAt: new Date().toISOString(),
    };
    devices.set(id, device);
    lastHardwareSeenAt = device.lastSeenAt;
    lanPresence.recordHardwareIp(conn.req?.socket?.remoteAddress); stage.updateHardwareStatus?.({ connected: devices.size > 0, reachable: lanPresence.getState().hardwareReachable, lastSeenAt: lastHardwareSeenAt });
    clearStaleWerewolfUi();
    conn.on('text', (text) => handleDeviceText(device, text));
    conn.on('binary', (buf) => handleDeviceBinary(device, buf));
    conn.on('close', () => {
      telemetry.disconnects += 1;
      stopDeviceVad(device); abortDeviceAsr(device); hardwareCtrl.stopPulse(device);
      speakerGaze.clearDevice(id); releaseDialogFocus(device, 'disconnect');
      device.listening = false; device.pipelineModeOverride = null;
      device.activeTurnAbort?.abort(new Error('Device disconnected'));
      if (devices.get(id) === device) { devices.delete(id); stage.updateHardwareStatus?.({ connected: devices.size > 0, reachable: lanPresence.getState().hardwareReachable, lastSeenAt: lastHardwareSeenAt }); }
    });
  });

  const start = () => new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => { httpServer.off('error', reject); lanPresence.start(); resolve(httpServer.address()); });
  });

  const stop = () => new Promise((resolve) => {
    relayHandoff.stop(); lanPresence.stop();
    for (const dev of devices.values()) { stopDeviceVad(dev); abortDeviceAsr(dev); }
    hardwareCtrl.stopAllPulses(); unbindWerewolf(); stage.close(); wss.close();
    if (!httpServer.listening) return resolve();
    httpServer.close(() => resolve());
  });

  return {
    start, stop, getStatus, getDiagnostics: ({ logLimit = 40, asrLimit = 20 } = {}) => ({ ok: true, audioFrontend: audioFrontend.getStatus(), lastDiagnostics: { ...lastDiagnostics }, telemetry: { ...telemetry, lastTurn: telemetry.lastTurn ? { ...telemetry.lastTurn } : null }, asrTelemetry: { summary: asrTelemetry.getSummary(), recent: asrTelemetry.getRecent(asrLimit) }, e2eTelemetry: { summary: e2eTelemetry.getSummary(), recent: e2eTelemetry.getRecent(asrLimit) }, recentLogs: logRing.getRecent(logLimit) }), getSpeechProvider, setSpeechProvider, getVolume, setVolume, getPipelineMode, setPipelineMode, setDevicePipelineMode, setRelayRouting: relayHandoff.setRelayRouting, bindSession, bindCompute,
    speak, capturePhoto, emoteMove, moveHead, setLed, bindWerewolf, unbindWerewolf, stepWerewolf: werewolf.stepNow, getWerewolfState: werewolf.getState,
    stageShow, stageControl, getStageState: stage.getState, address: () => httpServer.address(), handleHttpRequest, httpServer,
  };
}
