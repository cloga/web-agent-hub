import http from 'node:http';
import { createWebSocketServer } from './wsServer.mjs';
import { STACKCHAN_MSG, encodeStackChanFrame, decodeStackChanFrame, parseXiaozhiJson, buildHelloReply, buildTtsState, buildEmotionMessage } from './protocol.mjs';
import { createVisionRingBuffer } from './visionBuffer.mjs';
import { createSessionRouter } from './sessionRouter.mjs';
import { createSpeechProvider } from './speech.mjs';
import { createHubClient } from './hubClient.mjs';
import { createWerewolfClient } from './werewolfClient.mjs';
import { createWerewolfController, formatWerewolfSubtitlePrefix, buildWerewolfHudPayload, resolveWerewolfTtsProvider, canUseDirectWerewolfSpeech } from './werewolfBridge.mjs';
import { createStageHub } from './stageHub.mjs';
import { createCameraStreamHub } from './cameraStream.mjs';
import { speakToDevice as deliverSpeechToDevice, createHardwareController, resolveFirmwareEmotion, formatUnhandledMcpError } from './deviceSpeaker.mjs';
import { createSpeakerGazeController } from './speakerGaze.mjs';
import { createStreamingAsrManager } from './streamingAsr.mjs';
import { createAsrTelemetryStore } from './asrTelemetry.mjs';
import { createE2eTelemetryStore, recordGatewayE2eTurn } from './e2eTelemetry.mjs';
import { createListenModeController, createTurnTraceStore } from './turnTrace.mjs';
import { createAmbientGate } from './ambientGate.mjs';
import { createLogRingBuffer } from './logRing.mjs';
import { createSpeakerProfileStore, DEFAULT_VOICEPRINT_MIN_SCORE, buildVoiceprintSnapshot, manageVoiceprints as runManageVoiceprints } from './speakerProfile.mjs';
import { createOnnxVoiceprintExtractor } from './onnxVoiceprint.mjs';
import { createAudioFrontendFromOptions, createHighpassState } from './audioFrontend.mjs';
import { createLanPresenceProbe } from './lanPresence.mjs';
import { createDeviceHealthStore, createDeviceHealthSampler, extractOtaSystemInfo } from './deviceHealth.mjs';
import { createUplinkListenController } from './continuationWatch.mjs';
import { createPlaybackBargeIn, createVoiceTurnStop, isContinuousListen } from './playbackBargeIn.mjs';
import { createAudioFocusManager, AUDIO_CHANNELS, releaseDialogAfterAbort } from './audioFocus.mjs';
import { createControlSpeakCoordinator, selectPrimarySpeakTarget } from './controlSpeak.mjs';
import { createThinkingCueController } from './thinkingCue.mjs';
import { createGatewayNetworkAlert } from './networkAlert.mjs';
import { getVoiceCommandCatalog } from './voiceCommands.mjs';
import { createGatewayAsrTurnHandler } from './gatewayAsrTurn.mjs';
import { createGatewayHomeworkIntegration } from './homeworkWiring.mjs';
import { createMusicPlayer } from './musicPlayer.mjs';
import { parseAllowedMacSet, checkStageRequestAuth, checkDeviceWsAuth, checkControlRequestAuth, createGatewayHttpHandler, createRelayHandoffController, resolveClientRemoteAddress, resolveDeviceVisionUrl, isPublicOrProxiedRequest, getActiveOtaDownloads } from './httpHelpers.mjs';
import { computeGatewayActivity } from './supervisorProxy.mjs';
import { mergePreservedConnectedDevices } from './supervisorDrain.mjs';
import { PIPELINE_MODES, normalizePipelineMode, extractRequestedPipelineMode, createPipelineModeController } from './pipelineMode.mjs';

export { PIPELINE_MODES };

function applyDeviceEmotions(device, rawList) {
  if (!device || !Array.isArray(rawList)) return;
  const normalized = new Set();
  const limit = Math.min(rawList.length, 128);
  for (let i = 0; i < limit && normalized.size < 32; i += 1) {
    const item = rawList[i];
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase().slice(0, 32);
    if (clean) normalized.add(clean);
  }
  device.supportedEmotions = normalized;
}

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
    hubClient = createHubClient({ hubUrl, authHeader, cookie, hostToken, persistentPubSub: true }),
    werewolfClient = null,
    werewolfPollIntervalMs = 2000,
    stageMediaDir = '',
    stageHub = null,
    visionBuffer = createVisionRingBuffer(),
    captureCameraOnListen = true,
    maxKeyframesPerTurn = 4,
    maxAudioBytesPerUtterance = 4 * 1024 * 1024,
    lanUrl = '', externalPort = Number(process.env.STACKCHAN_EXTERNAL_PORT) || 0,
    version = '0.1.0', firmwareVersion = '', firmwareUrl = '', firmwareForce = false, getCachedFirmware = null, audioCodec = null,
    voicePromptHint = true,
    deepModel = String(process.env.STACKCHAN_DEEP_MODEL || '').trim(),
    pipelineMode = 'agent', vad = null, downlinkPacing = true, downlinkPrebufferFrames = 5, handoffPostTurnDelayMs = 800,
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
    onPreempt: () => { for (const dev of devices.values()) if (!dev.sleepTransition && dev.conn?.readyState === 'open') dev.conn.sendJson(buildTtsState('stop')); },
    logger,
  });
  const acquireDialogFocus = (device) => {
    if (!device.dialogFocus || device.dialogFocus.getFocus() === 'none') device.dialogFocus = audioFocus.acquire(AUDIO_CHANNELS.DIALOG, { owner: device.id });
  };
  const releaseDialogFocus = (device, reason = 'done') => { device?.dialogFocus?.release(reason); if (device) device.dialogFocus = null; };
  let lastHardwareSeenAt = '';
  const forwardDraining = (p, payload) => (typeof options.forwardToDraining === 'function' ? options.forwardToDraining(p, payload) : Promise.resolve(null));
  const { getPipelineMode, setPipelineMode: setLocalPipelineMode, getDevicePipelineMode, setDevicePipelineMode: setLocalDevicePipelineMode } = createPipelineModeController({ initialMode: pipelineMode, devices });
  const setPipelineMode = (mode, opts = {}) => { const res = setLocalPipelineMode(mode); return (!res.ok || opts?.__drainForwarded || typeof options.forwardToDraining !== 'function') ? res : forwardDraining('/control/mode', { mode: res.mode }).then(() => res); };
  const setDevicePipelineMode = (deviceId, mode, opts = {}) => (devices.has(String(deviceId || '').trim()) || opts?.__drainForwarded || typeof options.forwardToDraining !== 'function' ? setLocalDevicePipelineMode(deviceId, mode) : forwardDraining('/control/mode', { deviceId, mode }).then((r) => r || setLocalDevicePipelineMode(deviceId, mode)));
  const lastDiagnostics = {
    lastSttText: '', lastSttAt: null, lastSttBytes: 0, lastTtsPackets: 0,
    lastTtsAt: null, lastVadReason: '', lastVadRms: null, peakVadRms: null,
    lastVadMethod: '', lastVadSilenceMs: null, lastDenoiseMs: null, lastDenoiseChunks: 0, lastDenoiseApplied: false, lastDenoiseBackend: '', lastDenoiseMode: '', lastDenoiseDegraded: '', lastError: '',
    lastAbortReason: '', lastAbortAt: null,
    lastContinuationAt: null,
    lastNoiseDroppedText: '', lastNoiseDroppedAt: null, lastSpeaker: null,
    lastSttError: null, lastTtsError: null, lastTurnError: null,
  };
  const recentFiltered = [];
  const recordFiltered = (entry) => { recentFiltered.unshift(entry); if (recentFiltered.length > 15) recentFiltered.length = 15; };
  const snapshotLastDiagnostics = () => ({
    ...lastDiagnostics,
    lastSpeaker: lastDiagnostics.lastSpeaker ? { ...lastDiagnostics.lastSpeaker } : null,
    lastSttError: lastDiagnostics.lastSttError ? { ...lastDiagnostics.lastSttError } : null,
    lastTtsError: lastDiagnostics.lastTtsError ? { ...lastDiagnostics.lastTtsError } : null,
    lastTurnError: lastDiagnostics.lastTurnError ? { ...lastDiagnostics.lastTurnError } : null,
  });
  const telemetry = {
    turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null,
    bargeIns: 0, lastBargeInStopMs: null, stopTurnRequests: 0, stopTurnErrors: 0, stopTurnFailureRate: 0, postCueSuppressed: 0,
  };
  const stopVoiceTurn = createVoiceTurnStop({ hubClient, telemetry, logger });

  const supportsStackChanFrames = (device) => device?.usesStackChanFrames !== false;
  const continuationCaptureEnabled = options.continuationCapture !== undefined
    ? Boolean(options.continuationCapture)
    : !['0', 'false', 'off', 'no'].includes(String(process.env.STACKCHAN_CONTINUATION_CAPTURE ?? 'true').trim().toLowerCase());
  const parsedMaxContMerges = Number(options.maxContinuationMerges);
  const maxContinuationMerges = Number.isFinite(parsedMaxContMerges) && parsedMaxContMerges >= 0
    ? Math.min(8, Math.floor(parsedMaxContMerges))
    : 3;
  const audioFrontend = createAudioFrontendFromOptions(options, process.env, logger);
  const playback = createPlaybackBargeIn({
    audioCodec, audioFrontend, vad, telemetry, logger,
    onSpeech(device, carriedChunks, onsetAt) {
      abortDeviceTurn(device, { setIdle: false, reason: 'voice_barge_in', onsetAt });
      resumeAutoListening(device, { carriedChunks });
    },
  });
  const asrTelemetry = options.asrTelemetry || createAsrTelemetryStore({ logFile: options.asrTelemetryFile ?? process.env.STACKCHAN_ASR_TELEMETRY_FILE ?? '', logger });
  const e2eTelemetry = options.e2eTelemetry || createE2eTelemetryStore({ logFile: options.e2eTelemetryFile ?? process.env.STACKCHAN_E2E_TELEMETRY_FILE ?? '', logger });
  const turnTrace = options.turnTrace || createTurnTraceStore({ logFile: options.turnTraceFile ?? process.env.STACKCHAN_TURN_TRACE_FILE ?? '', maxEntries: options.turnTraceMaxEntries ?? process.env.STACKCHAN_TURN_TRACE_MAX_ENTRIES ?? 0, logger });
  const listenMode = options.listenMode || createListenModeController({ activeWindowMs: options.activeWindowMs ?? process.env.STACKCHAN_ACTIVE_WINDOW_MS });
  const ambientGate = options.ambientGate || createAmbientGate();
  const deviceHealth = options.deviceHealth || createDeviceHealthStore({ logFile: options.deviceHealthFile ?? '', logger });
  const getHardwareHealthSnapshot = () => deviceHealth.getSnapshot({ relayUpdateState: (typeof getUpdateStatus === 'function' ? getUpdateStatus() : updateStatus)?.state || '' });
  const streamingAsr = options.streamingAsrManager || createStreamingAsrManager({
    speechProvider,
    audioCodec,
    preprocessPcm16: audioFrontend.preprocessChunkPcm16,
    createChunkPreprocessState: createHighpassState, createStreamingDenoiseSession: audioFrontend.createStreamingDenoiseSession,
    volcengineConfig: options.volcengineAsr || null,
    ...(options.streamingAsrWebSocketImpl ? { WebSocketImpl: options.streamingAsrWebSocketImpl } : {}),
    enabled: options.streamingAsr ?? (process.env.STACKCHAN_STREAMING_ASR !== 'false'),
    logger,
  });
  const lanPresence = createLanPresenceProbe({ getConnectedCount: () => devices.size + (typeof options.getPreservedDevices === 'function' ? (options.getPreservedDevices()?.length || 0) : 0), onChange: (st) => stage.updateHardwareStatus?.({ connected: devices.size > 0 || (typeof options.getPreservedDevices === 'function' && (options.getPreservedDevices()?.length || 0) > 0), reachable: st.hardwareReachable, lastSeenAt: lastHardwareSeenAt }), onProbeResult: (r) => deviceHealth.recordLanPing(r), enabled: options.lanPresenceProbe ?? (process.env.STACKCHAN_LAN_PROBE !== 'false'), logger });
  const onnxVp = createOnnxVoiceprintExtractor({ modelPath: options.voiceprintModelPath ?? process.env.STACKCHAN_VOICEPRINT_MODEL, enabled: options.onnxVoiceprint ?? (process.env.STACKCHAN_ONNX_VOICEPRINT !== 'false'), logger });
  const speakerProfiles = createSpeakerProfileStore({ storePath: options.voiceprintStorePath ?? process.env.STACKCHAN_VOICEPRINT_PATH ?? '', gatePolicy: options.speakerGate ?? process.env.STACKCHAN_SPEAKER_GATE, minScore: onnxVp.available ? onnxVp.minScore : DEFAULT_VOICEPRINT_MIN_SCORE, externalExtractor: onnxVp.available ? onnxVp.extract : null, backend: onnxVp.backend, logger });
  const {
    stopDeviceVad, stopContinuationWatch, resetContinuationState, abortDeviceAsr, startDeviceAsr,
    createDeferredAsrSession, startAutoVad, startContinuationWatch, computePreSttMergePlan,
    resumeContinuationListening, resumeAutoListening, pushUplinkAudio,
  } = createUplinkListenController({
    audioCodec,
    audioFrontend,
    streamingAsr,
    vad,
    continuationCaptureEnabled,
    maxContinuationMerges,
    maxAudioBytesPerUtterance,
    captureCameraOnListen,
    supportsStackChanFrames,
    acquireDialogFocus, releaseDialogFocus, getHardwareCtrl: () => hardwareCtrl,
    stage,
    sessionRouter,
    lastDiagnostics,
    onVadSpeechEnd: (device, reason, meta) => {
      if (device.listening) void handleListenStop(device, { type: 'listen', state: 'stop', vadReason: reason, vadMeta: meta });
    },
    logger,
  });

  function selectTargetDevices(deviceId = '') {
    if (!deviceId) return Array.from(devices.values());
    const dev = devices.get(String(deviceId));
    return dev ? [dev] : [];
  }

  const getSpeechProvider = () => (typeof speechProvider?.getProvider === 'function' ? speechProvider.getProvider() : '');
  const getAsrProvider = () => (typeof speechProvider?.getAsrProvider === 'function' ? speechProvider.getAsrProvider() : getSpeechProvider());
  const getTtsProvider = () => (typeof speechProvider?.getTtsProvider === 'function' ? speechProvider.getTtsProvider() : getSpeechProvider());
  const getSpeechVoice = () => (typeof speechProvider?.getVoice === 'function' ? speechProvider.getVoice() : '');
  const getSpeechSpeed = () => (typeof speechProvider?.getSpeed === 'function' ? speechProvider.getSpeed() : null);
  const getSpeechPitch = () => (typeof speechProvider?.getPitch === 'function' ? speechProvider.getPitch() : null);
  const persistedSpeech = typeof sessionRouter.getSpeechConfig === 'function' ? sessionRouter.getSpeechConfig() : null;
  if (persistedSpeech && typeof speechProvider?.setProvider === 'function') {
    const restoreRes = speechProvider.setProvider(persistedSpeech.provider || '', {
      ...(persistedSpeech.asrProvider ? { asrProvider: persistedSpeech.asrProvider } : {}),
      ...(persistedSpeech.ttsProvider ? { ttsProvider: persistedSpeech.ttsProvider } : {}),
      ...(persistedSpeech.voice !== undefined ? { voice: persistedSpeech.voice } : {}),
      ...(persistedSpeech.speed !== undefined ? { speed: persistedSpeech.speed } : {}),
      ...(persistedSpeech.pitch !== undefined ? { pitch: persistedSpeech.pitch } : {}),
    });
    if (restoreRes?.ok) logger.info?.(`[stackchan-gateway] restored persisted speech config: asr=${getAsrProvider() || '-'} tts=${getTtsProvider() || '-'} voice=${getSpeechVoice() || '(default)'} speed=${getSpeechSpeed() ?? 1} pitch=${getSpeechPitch() ?? 0}`);
  }
  const setSpeechProvider = (provider, opts = {}) => {
    if (typeof speechProvider?.setProvider !== 'function') return { ok: false, error: 'Current speech provider does not support runtime switching.' };
    const res = speechProvider.setProvider(provider, opts);
    if (res?.ok && typeof sessionRouter.setSpeechConfig === 'function') {
      try {
        sessionRouter.setSpeechConfig({ provider: getSpeechProvider(), asrProvider: getAsrProvider(), ttsProvider: getTtsProvider(), voice: getSpeechVoice(), ...(getSpeechSpeed() !== null ? { speed: getSpeechSpeed() } : {}), ...(getSpeechPitch() !== null ? { pitch: getSpeechPitch() } : {}) });
      } catch (err) {
        logger.warn?.(`[stackchan-gateway] failed to persist speech config: ${err?.message || err}`);
      }
    }
    return res;
  };
  const getSpeedPreset = () => (typeof sessionRouter.getComputeBinding === 'function' ? (sessionRouter.getComputeBinding()?.speedPreset || '') : '');
  const setSpeedPreset = (preset) => (typeof sessionRouter.setSpeedPreset === 'function'
    ? sessionRouter.setSpeedPreset(preset)
    : { ok: false, error: 'setSpeedPreset unsupported.' });
  const thinkingCueEnabled = options.thinkingCue !== undefined
    ? Boolean(options.thinkingCue)
    : ['1', 'true', 'on', 'yes'].includes(String(process.env.STACKCHAN_THINKING_CUE ?? 'false').trim().toLowerCase());
  const toolCueEnabled = options.toolCue !== undefined
    ? Boolean(options.toolCue)
    : ['1', 'true', 'on', 'yes'].includes(String(process.env.STACKCHAN_TOOL_CUE ?? 'false').trim().toLowerCase());
  const thinkingCue = options.thinkingCueController || createThinkingCueController({
    speechProvider,
    audioCodec,
    downlinkPacing,
    downlinkPrebufferFrames,
    delayMs: options.thinkingCueDelayMs ?? process.env.STACKCHAN_THINKING_CUE_DELAY_MS,
    enabled: thinkingCueEnabled,
    toolCueEnabled,
    logger,
  });

  const getAsrCircuit = () => (typeof speechProvider?.getAsrCircuitState === 'function' ? speechProvider.getAsrCircuitState() : (typeof speechProvider?.getAsrCircuitStatus === 'function' ? speechProvider.getAsrCircuitStatus() : null));
  const manageVoiceprints = (payload = {}) => runManageVoiceprints(speakerProfiles, payload);
  function getStatus() {
    const localDevices = Array.from(devices.values()).map((d) => ({
      deviceId: d.id, mode: d.mode, pipelineMode: getDevicePipelineMode(d), pipelineModeOverride: d.pipelineModeOverride || null,
      listening: d.listening, protocolVersion: d.protocolVersion ?? null, usesStackChanFrames: d.usesStackChanFrames ?? null,
      firmwareVersion: d.firmwareVersion || '', supportedEmotions: d.supportedEmotions ? Array.from(d.supportedEmotions) : [],
      audioFormat: d.audioFormat || '', audioSampleRate: d.audioSampleRate || 16000, audioFrameDurationMs: d.audioFrameDurationMs || 60,
      transportRoute: d.transportRoute || 'lan', uplinkFrames: d.uplinkFrames || 0, downlinkPackets: d.downlinkPackets || 0, lastVadReason: d.lastVadReason || '', lastSeenAt: d.lastSeenAt,
    }));
    const connectedDevices = mergePreservedConnectedDevices(localDevices, typeof options.getPreservedDevices === 'function' ? options.getPreservedDevices() : [], { defaultPipelineMode: getPipelineMode() });
    return {
      ok: true, pipelineMode: getPipelineMode(), connectedDevices,
      lastHardwareSeenAt: lastHardwareSeenAt || connectedDevices[0]?.lastSeenAt || '', ...lanPresence.getState(),
      activeSession: sessionRouter.getActiveSession(),
      computeBinding: typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null,
      speedPreset: getSpeedPreset(),
      visionStats: visionBuffer.stats(),
      speechConfigured: Boolean(speechProvider?.configured), speechProvider: getSpeechProvider(), asrProvider: getAsrProvider(), ttsProvider: getTtsProvider(), speechVoice: getSpeechVoice(), speechSpeed: getSpeechSpeed(), speechPitch: getSpeechPitch(),
      asrCircuit: getAsrCircuit(),
      voiceprints: buildVoiceprintSnapshot(speakerProfiles), recentFiltered: recentFiltered.map((e) => ({ ...e })),
      volume: getVolume(),
      audioFrontend: audioFrontend.getStatus(),
      voiceCommands: getVoiceCommandCatalog(),
      lastDiagnostics: snapshotLastDiagnostics(), telemetry: { ...telemetry, lastTurn: telemetry.lastTurn ? { ...telemetry.lastTurn } : null }, asrTelemetry: asrTelemetry.getSummary(), e2eTelemetry: e2eTelemetry.getSummary(), hardwareHealth: getHardwareHealthSnapshot(),
      cloudConnectivity: networkAlert.getState(),
      werewolf: werewolf.getState(), homework: homework.getState(), music: musicPlayer.getStatus(), stage: stage.getState(), cameraStream: cameraStream.getState(),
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
  const persistedVolume = typeof sessionRouter.getVolume === 'function' ? sessionRouter.getVolume() : null;
  const hardwareCtrl = createHardwareController({ initialVolume: persistedVolume !== null ? persistedVolume : (options.initialVolume ?? process.env.STACKCHAN_SPEAKER_VOLUME), devices, visionUrl, visionToken: cleanDeviceToken });
  const healthSampler = createDeviceHealthSampler({ deviceHealth, getDeviceStatus: hardwareCtrl.getDeviceStatus, devices, initialDelayMs: options.healthProbeInitialDelayMs, intervalMs: options.healthProbeIntervalMs, logger });
  const cameraStream = createCameraStreamHub({ visionBuffer, onStreamControl: (args) => hardwareCtrl.setCameraStream(args).deviceCount, onStateChange: (cs) => stage.updateCameraStatus?.(cs), stopGraceMs: options.cameraStreamStopGraceMs, attachGraceMs: options.cameraStreamAttachGraceMs, logger });
  const autoVisualGaze = options.visualGazeTracking !== undefined ? options.visualGazeTracking === true : process.env.STACKCHAN_VISUAL_GAZE === 'true';
  const speakerGaze = createSpeakerGazeController({
    moveHead: (args) => hardwareCtrl.moveHead({ ...args, fromGaze: true }), setCameraStream: hardwareCtrl.setCameraStream, isCameraStreaming: () => cameraStream.getState().streaming,
    waitForFrame: (since, opts) => visionBuffer.waitForFrame(since, opts),
    enabled: options.autoGaze ?? (process.env.STACKCHAN_AUTO_GAZE !== 'false'), visualTrackingEnabled: options.visualGazeTracking ?? (process.env.STACKCHAN_VISUAL_GAZE !== 'false'),
    defaultPitch: options.gazePitch ?? process.env.STACKCHAN_GAZE_PITCH, idlePitch: options.gazeIdlePitch ?? process.env.STACKCHAN_GAZE_IDLE_PITCH, logger,
  });
  hardwareCtrl.setGazeController(speakerGaze);
  const { getVolume } = hardwareCtrl;
  const moveHead = (args = {}) => (selectTargetDevices(args?.deviceId).length > 0 || args?.__drainForwarded || typeof options.forwardToDraining !== 'function' ? hardwareCtrl.moveHead(args) : forwardDraining('/control/move-head', args).then((r) => r || hardwareCtrl.moveHead(args)));
  const setLed = (args = {}) => (selectTargetDevices(args?.deviceId).length > 0 || args?.__drainForwarded || typeof options.forwardToDraining !== 'function' ? hardwareCtrl.setLed(args) : forwardDraining('/control/led', args).then((r) => r || hardwareCtrl.setLed(args)));
  const setVolume = (rawVolume) => {
    const res = hardwareCtrl.setVolume(rawVolume);
    if (res?.ok && typeof sessionRouter.setVolume === 'function') {
      try { sessionRouter.setVolume(res.volume); } catch (err) { logger.warn?.(`[stackchan-gateway] failed to persist volume: ${err?.message || err}`); }
    }
    return res;
  };
  const warmThinkingCues = (opts = {}) => thinkingCue.warmUp({ device: opts.device ?? (Array.from(devices.values()).find((d) => d?.conn?.readyState === 'open') || null), volume: opts.volume ?? getVolume() });
  const networkAlert = createGatewayNetworkAlert({ options, speechProvider, audioCodec, devices, setLed, getVolume, stage, sessionRouter, downlinkPacing, downlinkPrebufferFrames, logger });

  function speakToDevice(device, text, opts = {}) {
    if (device._speakingNow) telemetry.overlaps += 1;
    const run = async () => {
      if (opts?.signal?.aborted) return { spokenSentences: 0, sentPackets: 0, ttsErrors: 0 };
      if (device?.activeStreamSpeaker) {
        device.audioEpoch = (Number(device.audioEpoch) || 0) + 1;
        await device.activeStreamSpeaker.abort?.().catch(() => {});
      }
      device._speakingNow = true;
      try {
        const res = await deliverSpeechToDevice(device, text, { ...opts, volume: getVolume(), speechProvider, audioCodec, downlinkPacing, downlinkPrebufferFrames, hardwareCtrl, lastDiagnostics, logger });
        if (res?.ttsErrors > 0) telemetry.ttsErrors += res.ttsErrors;
        return res;
      } catch (err) { telemetry.ttsErrors += 1; throw err; } finally { device._speakingNow = false; }
    };
    const next = (device._speakChain || Promise.resolve()).catch(() => {}).then(run);
    device._speakChain = next.catch(() => {});
    return next;
  }

  const controlSpeak = createControlSpeakCoordinator({ audioFocus, AUDIO_CHANNELS, ...(options.controlSpeakDedupMs !== undefined ? { dedupWindowMs: options.controlSpeakDedupMs } : {}) });

  async function runSpeak(args = {}, { useAlertFocus = true } = {}) {
    const { text = '', audio = null, deviceId = '', signal = null } = args;
    const cleanText = String(text || '').trim();
    if (!cleanText && !((Buffer.isBuffer(audio) || audio instanceof Uint8Array) && audio.length > 0)) return { ok: false, error: 'text is required' };
    const targets = useAlertFocus ? selectPrimarySpeakTarget(devices, deviceId) : selectTargetDevices(deviceId);
    if (targets.length === 0) { const fwd = await forwardDraining('/control/speak', args); return fwd || { ok: false, error: deviceId ? `Device not connected: ${deviceId}` : 'No connected StackChan devices' }; }
    const execute = async (effectiveSignal) => {
      if (!args.skipStageSubtitle && cleanText) { clearStaleWerewolfUi(); stage.updateSubtitle({ author: 'StackChan', text: cleanText, emotion: args.emotion || 'neutral', session: sessionRouter.getActiveSession() }); }
      const results = await Promise.all(targets.map((d) => speakToDevice(d, cleanText, { ...args, signal: effectiveSignal })));
      return { ok: true, deviceCount: targets.length, deviceId: targets[0]?.id || '', spokenSentences: results.reduce((a, r) => a + r.spokenSentences, 0), sentPackets: results.reduce((a, r) => a + r.sentPackets, 0) };
    };
    return useAlertFocus ? controlSpeak.runControlSpeak({ text: cleanText, targetKey: targets[0]?.id || String(deviceId || ''), signal, execute }) : execute(signal);
  }
  const speakDirect = (args = {}) => runSpeak(args, { useAlertFocus: false });
  const speak = (args = {}) => runSpeak(args, { useAlertFocus: true });

  function emoteMove(args = {}) {
    const { emotion = '', pan = null, tilt = null, deviceId = '' } = args;
    const targets = selectTargetDevices(deviceId);
    if (targets.length === 0) {
      if (typeof options.forwardToDraining === 'function' && !args.__drainForwarded) return forwardDraining('/control/emote', args).then((r) => r || { ok: false, error: deviceId ? `Device not connected: ${deviceId}` : 'No connected StackChan devices' });
      return { ok: false, error: deviceId ? `Device not connected: ${deviceId}` : 'No connected StackChan devices' };
    }
    const hasMotion = (pan !== null && pan !== undefined) || (tilt !== null && tilt !== undefined);
    for (const dev of targets) {
      if (emotion) {
        const resolvedEmotion = resolveFirmwareEmotion(String(emotion), dev);
        dev.conn.sendJson(buildEmotionMessage(resolvedEmotion));
        if (supportsStackChanFrames(dev)) {
          dev.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_AVATAR, { emotion: resolvedEmotion }));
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
    if (game?.gameId) { latestStageWerewolfGame = game; if (cameraStream.getState().streaming && cameraStream.getState().viewers === 0) cameraStream.setDesiredStreaming(false, { reason: 'werewolf_override' }); stage.updateWerewolf(game); syncWerewolfHud(game); }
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
    getPreferredTtsProvider: () => resolveWerewolfTtsProvider({ speechProvider, getTtsProvider }),
    canUseDirectSpeech: () => canUseDirectWerewolfSpeech({ speechProvider, getTtsProvider }),
    speakItem: ({ text, voice, rate = '', emotion, pan, audio, postState = '', subtitlePrefix = '', item, signal = null }) => {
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
      return speakDirect({ text, voice, rate, emotion, pan, audio, postState, subtitlePrefix: resolvedPrefix, skipStageSubtitle: true, signal });
    },
    emoteMove,
    onStateChange: (state) => { for (const dev of devices.values()) hardwareCtrl.setFeedbackState(dev, state); },
    getFocusSignal: () => audioFocus.getActiveSignal(AUDIO_CHANNELS.CONTENT),
    pollIntervalMs: werewolfPollIntervalMs,
    logger,
  });

  async function bindWerewolf(gameId, opts = {}) {
    if (homework.isActive()) void homework.stopHomework({ speakGoodbye: false });
    for (const dev of devices.values()) {
      if (dev.activeTurnAbort) { dev.activeTurnAbort.abort(new Error('Superseded by Werewolf narration')); dev.activeTurnAbort = null; hardwareCtrl.stopPulse(dev); }
      releaseDialogFocus(dev, 'superseded');
    }
    if (speechProvider?.configured && typeof speechProvider.getCapabilities === 'function' && !speechProvider.getCachedCapabilities?.({ allowStale: true })) {
      await speechProvider.getCapabilities().catch(() => null);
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

  const homework = createGatewayHomeworkIntegration({
    options, env: process.env, devices, visionBuffer, hardwareCtrl, speak: speakDirect, stage, audioFocus, AUDIO_CHANNELS,
    hubClient, sessionRouter, resolveTargetSession, unbindWerewolf, schedulePostTurn: (r) => relayHandoff.schedulePostTurn(r), logger,
  });
  const musicPlayer = options.musicPlayer || createMusicPlayer({ musicDir: options.musicDir || process.env.STACKCHAN_MUSIC_DIR, audioFocus, devices, pacing: downlinkPacing, prebufferFrames: downlinkPrebufferFrames, ...(options.musicSpawnImpl ? { spawnImpl: options.musicSpawnImpl } : {}), ...(options.musicLookupImpl ? { lookupImpl: options.musicLookupImpl } : {}), logger });
  hardwareCtrl.setGazeSuppressedCheck(() => homework.isActive());

  async function capturePhoto(args = {}) {
    const { seconds = 15, maxFrames = maxKeyframesPerTurn, question = '', prompt = '', sessionId = '', uploadToHub = false, deviceId = '', timeoutMs = 12_000 } = args;
    let frames = [], triggeredDeviceCapture = false;
    const targets = selectTargetDevices(deviceId);
    if (targets.length === 0 && typeof options.forwardToDraining === 'function' && !args.__drainForwarded) { const fwd = await forwardDraining('/control/photo', args); if (fwd) return fwd; }
    if (targets.length > 0 && targets[0].mcpSupported) {
      const startedAt = Date.now();
      targets[0].capturingPhotoCount = (targets[0].capturingPhotoCount || 0) + 1;
      try {
        triggeredDeviceCapture = hardwareCtrl.requestMcpPhoto(targets[0], question || prompt);
        if (triggeredDeviceCapture) frames = await visionBuffer.waitForFrame(startedAt, { seconds, maxFrames, timeoutMs, deviceId: targets[0].id });
      } finally {
        targets[0].capturingPhotoCount = Math.max(0, (targets[0].capturingPhotoCount || 1) - 1);
      }
    }
    if (frames.length === 0) frames = visionBuffer.sampleFrames({ seconds, maxFrames });
    if (frames.length === 0 && targets.length > 0 && !targets[0].mcpSupported && supportsStackChanFrames(targets[0])) {
      const startedAt = Date.now();
      triggeredDeviceCapture = true;
      targets[0].capturingPhotoCount = (targets[0].capturingPhotoCount || 0) + 1;
      try {
        targets[0].conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.AIMED_TAKE_PHOTO));
        frames = await visionBuffer.waitForFrame(startedAt, { seconds, maxFrames, timeoutMs: Math.min(timeoutMs, 3000), deviceId: targets[0].id });
      } finally {
        targets[0].capturingPhotoCount = Math.max(0, (targets[0].capturingPhotoCount || 1) - 1);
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
          executionMode: 'readonly',
          ...(cb?.model ? { model: cb.model } : {}),
          ...(cb?.reasoningEffort ? { reasoningEffort: cb.reasoningEffort } : {}),
          ...(cb?.contextTier ? { contextTier: cb.contextTier } : {}),
        });
        result.turnId = turn.turnId;
      }
    }
    return result;
  }

  function abortDeviceTurn(device, { setIdle = true, reason, onsetAt = null } = {}) {
    const { activeTurnSessionId, activeTurnId, activeTurnAbort } = device;
    if (onsetAt === null && device.replyPlayback) onsetAt = Date.now();
    playback.stop(device); stopDeviceVad(device); resetContinuationState(device); abortDeviceAsr(device);
    device.listening = false; device.suppressAutoListenUntil = 0; device.powerTransitionUntil = 0;
    device.audioEpoch = (Number(device.audioEpoch) || 0) + 1;
    playback.interrupt(device, onsetAt);
    void device.activeStreamSpeaker?.abort?.().catch((err) => logger.warn?.(`[stackchan-gateway] stream abort failed: ${err?.message || err}`));
    activeTurnAbort?.abort(new Error('Device barge-in abort'));
    device.activeTurnAbort = null; device.activeTurnSessionId = ''; device.activeTurnId = '';
    lastDiagnostics.lastAbortReason = reason; lastDiagnostics.lastAbortAt = new Date().toISOString();
    logger.info?.(`[stackchan-gateway] abortDeviceTurn reason=${reason} session=${activeTurnSessionId || '-'} hadActiveTurn=${Boolean(activeTurnAbort)}`);
    void stopVoiceTurn(activeTurnSessionId, activeTurnId);
    if (device.conn.readyState !== 'open') hardwareCtrl.stopPulse(device);
    else if (setIdle) {
      hardwareCtrl.setFeedbackState(device, 'idle');
      relayHandoff.schedulePostTurn('abort');
    }
  }

  const stageShow = (opts) => { clearStaleWerewolfUi(); const res = stage.show(opts); if (res?.ok && opts?.kind === 'camera') cameraStream.setDesiredStreaming(true, { reason: 'stage_show' }); else if (res?.ok && opts?.kind !== 'camera' && cameraStream.getState().streaming) cameraStream.setDesiredStreaming(false, { reason: 'stage_switch' }); return res; };
  const stageControl = (opts) => { if (opts?.action === 'clear') clearStaleWerewolfUi(); const res = stage.control(opts); if (res?.ok && opts?.action === 'camera_on') cameraStream.setDesiredStreaming(true, { reason: 'stage_control' }); else if (res?.ok && (opts?.action === 'camera_off' || opts?.action === 'clear')) cameraStream.setDesiredStreaming(false, { reason: 'stage_control' }); return res; };
  const stageFacade = { ...stage, show: stageShow, control: stageControl };

  const handleListenStop = createGatewayAsrTurnHandler({
    captureCameraOnListen, maxKeyframesPerTurn, voicePromptHint, deepModel, downlinkPacing, downlinkPrebufferFrames,
    ...(options.inactivityProbeTimeoutMs !== undefined ? { inactivityProbeTimeoutMs: options.inactivityProbeTimeoutMs } : {}), ...(options.sleepDelayMs !== undefined ? { sleepDelayMs: options.sleepDelayMs } : {}), ...(options.timezone !== undefined ? { timezone: options.timezone } : {}),
    supportsStackChanFrames, stopDeviceVad, abortDeviceAsr, createDeferredAsrSession, acquireDialogFocus, releaseDialogFocus, resumeAutoListening,
    startContinuationWatch, stopContinuationWatch, resetContinuationState, computePreSttMergePlan, resumeContinuationListening,
    schedulePostTurn: (reason) => relayHandoff.schedulePostTurn(reason),
    getDevicePipelineMode, getSpeechProvider, getAsrProvider, getSpeechVoice, setSpeechProvider, getSpeedPreset, setSpeedPreset, getVolume, setVolume,
    speechProvider, audioCodec, audioFrontend, asrTelemetry, e2eTelemetry, recordGatewayE2eTurn, thinkingCue, networkAlert, speakerProfiles, speakerGaze, listenMode, ambientGate, turnTrace, hardwareCtrl,
    stage: stageFacade, sessionRouter, hubClient, werewolf, unbindWerewolf, homework, musicPlayer, clearWerewolfUi, clearStaleWerewolfUi, audioFocus, visionBuffer,
    resolveTargetSession, speakToDevice, stopVoiceTurn, recordFiltered, lastDiagnostics, telemetry, logger,
  });

  function handleDeviceText(device, rawText) {
    device.lastSeenAt = new Date().toISOString();
    lastHardwareSeenAt = device.lastSeenAt;
    const msg = parseXiaozhiJson(rawText);
    if (!msg) return;
    if (device.sleepTransition && msg.type !== 'mcp') {
      if (msg.type !== 'abort' || device.sleepTransition.closing) return;
      device.sleepTransition = null;
    }

    if (msg.type === 'hello') {
      const ap = msg.audioParams;
      device.protocolVersion = msg.version;
      device.mcpSupported = Boolean(msg.features?.mcp);
      device.voiceBargeIn = msg.features?.stackchan_barge_in === true;
      if (Array.isArray(msg.features?.emotions)) applyDeviceEmotions(device, msg.features.emotions);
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
        hardwareCtrl.initMcp(device, resolveDeviceVisionUrl(device.conn?.req, visionUrl, { lanUrl, externalPort })); hardwareCtrl.syncDevice(device); hardwareCtrl.restoreScreenOnWake?.(device); void hardwareCtrl.discoverMcpTools?.(device).catch?.(() => {}); cameraStream.syncConnectedDevice(device); healthSampler.scheduleOnHello(device);
      }
      if (networkAlert.getState().alertActive) networkAlert.onDeviceConnected(device);
      else hardwareCtrl.setFeedbackState(device, 'idle');
    } else if (msg.type === 'session' && msg.action === 'bind') {
      const bound = sessionRouter.bindSession(msg.sessionId || msg.alias || '', { alias: msg.sessionId && msg.alias ? msg.alias : '', reason: 'device' });
      device.conn.sendJson({ type: 'session', ok: bound.ok, sessionId: bound.sessionId || '', alias: bound.alias || '', ...(bound.error ? { error: bound.error } : {}) });
    } else if (msg.type === 'listen' && msg.state === 'start') {
      if (device.activeTurnAbort && (device.capturingPhotoCount || 0) > 0) {
        logger.info?.('[stackchan-gateway] ignoring spurious listen:start during active capturePhoto');
        return;
      }
      const mode = msg.mode || device.mode;
      const continuous = isContinuousListen(mode);
      if (continuous) {
        if (device.powerTransitionUntil > Date.now()) return;
        if (device.suppressAutoListenUntil > Date.now()) { telemetry.postCueSuppressed += 1; return; }
        if (device.replyPlayback || device.continuationWatch || (device.listening && device.mode === mode)) return;
      }
      const sameReplyEnded = continuous && device.activeTurnAbort && device.replyStartedFor === device.activeTurnAbort;
      if (device.replyPlayback || (device.activeTurnAbort && !sameReplyEnded)) abortDeviceTurn(device, { setIdle: false, reason: 'listen_start' });
      acquireDialogFocus(device);
      stopDeviceVad(device);
      resetContinuationState(device);
      device.mode = mode;
      device.audioChunks = [];
      device.audioBytes = 0;
      device.listening = true;
      lastDiagnostics.peakVadRms = null;
      hardwareCtrl.setFeedbackState(device, 'listening');
      if (autoVisualGaze && device.mcpSupported && !werewolf.isActive() && !homework.isActive()) void speakerGaze.trackSpeakerVisually(device);
      if (captureCameraOnListen && supportsStackChanFrames(device)) {
        device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
      }
      startDeviceAsr(device);
      if (continuous) startAutoVad(device);
    } else if (msg.type === 'listen' && msg.state === 'stop') {
      if (device.listening || !device.activeTurnAbort || msg.text) void handleListenStop(device, msg);
    } else if (msg.type === 'mcp' && msg.payload) {
      const handled = hardwareCtrl.handleMcpResponse?.(device, msg.payload);
      if (!handled) { const mcpErr = formatUnhandledMcpError(msg.payload); if (mcpErr) logger.warn?.(`[stackchan-gateway] device MCP error (${device.id}): ${mcpErr}`); }
      const result = msg.payload.result;
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        if (typeof result.serverInfo?.version === 'string') {
          const ver = result.serverInfo.version.trim().slice(0, 64);
          if (ver) device.firmwareVersion = ver;
        }
        if (Array.isArray(result.capabilities?.emotions)) applyDeviceEmotions(device, result.capabilities.emotions);
      }
    } else if (msg.type === 'abort') {
      device.powerTransitionUntil = 0;
      releaseDialogAfterAbort(device, msg.reason === 'wake_word_detected', releaseDialogFocus);
      if (audioFocus.getForeground()?.channel === AUDIO_CHANNELS.CONTENT) werewolf.interruptNarration();
      abortDeviceTurn(device, { reason: 'device_abort' });
    }
  }

  function handleDeviceBinary(device, buf) {
    device.lastSeenAt = new Date().toISOString();
    const decoded = device.usesStackChanFrames === false ? null : decodeStackChanFrame(buf);
    device.usesStackChanFrames = Boolean(decoded);
    if (!decoded || decoded.msgType === STACKCHAN_MSG.OPUS) {
      const audio = decoded ? decoded.payload : buf;
      if (!playback.push(device, audio)) pushUplinkAudio(device, audio);
    } else if (decoded.msgType === STACKCHAN_MSG.JPEG) {
      visionBuffer.push(decoded.payload, { deviceId: device.id }); cameraStream.pushFrame(decoded.payload, { deviceId: device.id });
    } else if (decoded.msgType === STACKCHAN_MSG.PING) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.PONG));
    }
  }

  const relayHandoff = createRelayHandoffController({ devices, rebootDevice: (d) => hardwareCtrl.rebootDevice(d), isBusy: () => werewolf.isActive() || homework.isActive() || musicPlayer.isActive(), postTurnDelayMs: handoffPostTurnDelayMs, logger });
  const checkStageAuth = (req, url) => checkStageRequestAuth(req, url, { controlToken: cleanControlToken, deviceToken: cleanDeviceToken, publicBaseUrl: cleanPublicBaseUrl });
  const checkControlAuth = (req, res) => checkControlRequestAuth(req, res, { controlToken: cleanControlToken });

  const handleHttpRequest = createGatewayHttpHandler({
    getStatus, getPipelineMode, setPipelineMode, setDevicePipelineMode, pipelineModes: PIPELINE_MODES,
    sessionRouter, werewolf, bindWerewolf, unbindWerewolf, homework, musicPlayer, stage: stageFacade, speak, setSpeechProvider,
    capturePhoto, emoteMove, moveHead, setLed, speakerProfiles, asrTelemetry, e2eTelemetry, cameraStream,
    onVisionUpload: (jpeg, meta = {}) => { visionBuffer.push(jpeg, { deviceId: meta.deviceId || 'mcp-camera', isStreamFrame: Boolean(meta.isStreamFrame) }); cameraStream.pushFrame(jpeg, meta); },
    checkStageAuth, checkControlAuth, stageAuthOpts: { controlToken: cleanControlToken, deviceToken: cleanDeviceToken, publicBaseUrl: cleanPublicBaseUrl },
    otaConfig: { otaToken: cleanOtaToken, allowedMacSet, publicBaseUrl: cleanPublicBaseUrl, lanUrl, host, port, deviceToken: cleanDeviceToken, version, firmwareVersion, firmwareUrl, firmwareForce, getCachedFirmware, getRelayRouting: relayHandoff.getState, onStandbyOtaRedirect: relayHandoff.clearPending, onOtaTelemetry: (parsed, meta) => { const info = extractOtaSystemInfo(parsed, meta); if (info) deviceHealth.recordOtaCheck(info); }, onOtaDownloadIdle: () => relayHandoff.schedulePostTurn('ota_download_end'), logger },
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
        const msg = parseXiaozhiJson(raw), payload = msg?.raw || msg;
        if (msg?.type === 'stage.human_action' && payload?.text && werewolf.isActive()) void werewolf.handleVoiceInput(String(payload.text)).then((res) => { if (res?.unbound) clearWerewolfUi(); });
        else if (msg?.type === 'stage.camera_control') {
          if (payload?.action === 'snapshot') void capturePhoto({ maxFrames: 1, timeoutMs: 8000 }).catch(() => {});
          else if (typeof payload?.enabled === 'boolean') stageControl({ action: payload.enabled ? 'camera_on' : 'camera_off' });
        } else if (msg?.type === 'stage.homework_control' && payload?.action) {
          void homework.controlHomework(payload).catch(() => {});
        }
      });
      return;
    }
    const rawPipelineMode = extractRequestedPipelineMode(conn.url, conn.req);
    const pipelineModeOverride = rawPipelineMode ? normalizePipelineMode(rawPipelineMode) : null;
    if (rawPipelineMode && !pipelineModeOverride) { conn.close(1008, `Invalid pipelineMode; expected one of: ${PIPELINE_MODES.join(', ')}`); return; }
    const id = String(conn.url.searchParams.get('deviceId') || conn.req.headers['device-id'] || conn.req.headers['x-device-id'] || '').trim() || conn.id;
    if (devices.get(id)?.sleepTransition) { conn.close(1000, 'sleep_in_progress'); return; }
    const device = {
      id, conn, mode: 'manual', pipelineModeOverride, protocolVersion: null, transportRoute: isPublicOrProxiedRequest(conn.req) ? 'tunnel' : 'lan',
      onReplyPlayback: (started) => { if (started) { stopContinuationWatch(device); playback.start(device); } else playback.stop(device); },
      usesStackChanFrames: conn.url.pathname === '/stackChan/ws' ? true : null,
      firmwareVersion: '', supportedEmotions: null,
      audioFormat: '', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60,
      listening: false, audioChunks: [], audioBytes: 0, uplinkFrames: 0, downlinkPackets: 0,
      lastVadReason: '', vad: null, asrSession: null, asrDeferred: false, idleFramesSinceNoSpeech: 0, lastPartialTranscript: '', lastPartialAt: 0,
      continuationWatch: null, continuationPrefix: '', continuationCount: 0, continuationMode: false,
      dialogFocus: null, activeTurnAbort: null, activeTurnSessionId: '', activeTurnId: '', capturingPhotoCount: 0,
      lastAssistantReply: '', pendingPowerOff: null, powerTransitionUntil: 0, sleepTransition: null, mcpTools: null,
      lastSeenAt: new Date().toISOString(),
    };
    devices.set(id, device);
    deviceHealth.recordConnect?.({ deviceId: id });
    lastHardwareSeenAt = device.lastSeenAt;
    lanPresence.recordHardwareIp(resolveClientRemoteAddress(conn.req)); deviceHealth.resetLanPing?.(); stage.updateHardwareStatus?.({ connected: devices.size > 0, reachable: lanPresence.getState().hardwareReachable, lastSeenAt: lastHardwareSeenAt });
    clearStaleWerewolfUi();
    conn.on('text', (text) => handleDeviceText(device, text));
    conn.on('binary', (buf) => handleDeviceBinary(device, buf));
    conn.on('close', (ev = {}) => {
      telemetry.disconnects += 1;
      healthSampler.clearDevice(device); deviceHealth.recordDisconnect({ deviceId: id, code: ev?.code ?? null, reason: ev?.reason || '', isSleep: Boolean(device.sleepTransition) });
      playback.stop(device); stopDeviceVad(device); resetContinuationState(device); abortDeviceAsr(device); hardwareCtrl.stopPulse(device); hardwareCtrl.clearDeviceMcp?.(device, 'Device disconnected'); visionBuffer.cancelWaiters?.(id);
      speakerGaze.clearDevice(id); listenMode.clearDevice(id); ambientGate.clearDevice(id); releaseDialogFocus(device, 'disconnect'); musicPlayer.handleDeviceDisconnect(id);
      device.listening = false; device.pipelineModeOverride = null;
      device.activeTurnAbort?.abort(new Error('Device disconnected'));
      if (devices.get(id) === device) { devices.delete(id); stage.updateHardwareStatus?.({ connected: devices.size > 0, reachable: lanPresence.getState().hardwareReachable, lastSeenAt: lastHardwareSeenAt }); }
    });
  });

  const start = () => new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      lanPresence.start(); healthSampler.start();
      if (typeof speechProvider?.getCapabilities === 'function') {
        void speechProvider.getCapabilities().catch(() => {});
      }
      resolve(httpServer.address());
    });
  });

  const stop = () => new Promise((resolve) => {
    relayHandoff.stop(); lanPresence.stop(); healthSampler.stop(); cameraStream.close(); visionBuffer.cancelWaiters?.(); homework.destroy(); musicPlayer.destroy();
    for (const dev of Array.from(devices.values())) {
      stopDeviceVad(dev); resetContinuationState(dev); abortDeviceAsr(dev); dev.listening = false;
      if (dev.activeTurnAbort) { dev.activeTurnAbort.abort(new Error('Gateway shutting down')); dev.activeTurnAbort = null; }
      releaseDialogFocus(dev, 'shutdown');
      try { dev.conn?.close?.(1012, 'Gateway restarting'); } catch { /* ignore */ }
    }
    devices.clear(); hardwareCtrl.stopAllPulses(); unbindWerewolf(); stage.close?.(); hubClient?.close?.(); wss.close();
    if (!httpServer.listening) return resolve();
    httpServer.close(() => resolve()); httpServer.closeIdleConnections?.(); httpServer.closeAllConnections?.();
  });

  return {
    start, stop, getStatus, getLocalAudioSettings: () => ({ ...speakerProfiles.getPersistedSettings(), volume: sessionRouter.getVolume?.() != null }), getActivityState: () => computeGatewayActivity({ devices, otaDownloads: getActiveOtaDownloads(), homeworkActive: homework.isActive(), werewolfActive: werewolf.isActive(), musicActive: musicPlayer.isActive() }), getDiagnostics: ({ logLimit = 40, asrLimit = 20 } = {}) => ({ ok: true, volume: getVolume(), audioFrontend: audioFrontend.getStatus(), asrCircuit: getAsrCircuit(), voiceprints: buildVoiceprintSnapshot(speakerProfiles), recentFiltered: recentFiltered.map((e) => ({ ...e })), lastDiagnostics: snapshotLastDiagnostics(), telemetry: { ...telemetry, lastTurn: telemetry.lastTurn ? { ...telemetry.lastTurn } : null }, asrTelemetry: { summary: asrTelemetry.getSummary(), recent: asrTelemetry.getRecent(asrLimit) }, e2eTelemetry: { summary: e2eTelemetry.getSummary(), recent: e2eTelemetry.getRecent(asrLimit) }, turnTrace: turnTrace.getSummary(), ambientGate: ambientGate.getSummary(), hardwareHealth: getHardwareHealthSnapshot(), cloudConnectivity: networkAlert.getState(), recentLogs: logRing.getRecent(logLimit) }), manageVoiceprints, getSpeechProvider, setSpeechProvider, getSpeedPreset, setSpeedPreset, warmThinkingCues, warmOfflineAlertCues: (opts = {}) => networkAlert.warmUp({ device: opts.device ?? (Array.from(devices.values()).find((d) => d?.conn?.readyState === 'open') || null), volume: opts.volume ?? getVolume() }), recordHubHeartbeatResult: networkAlert.recordHeartbeatResult, getVolume, setVolume, getPipelineMode, setPipelineMode, setDevicePipelineMode, setRelayRouting: relayHandoff.setRelayRouting, bindSession, bindCompute,
    speak, capturePhoto, emoteMove, moveHead, setLed, bindWerewolf, unbindWerewolf, stepWerewolf: werewolf.stepNow, getWerewolfState: werewolf.getState,
    startHomework: homework.startHomework, stopHomework: homework.stopHomework, controlHomework: homework.controlHomework, getHomeworkState: homework.getState,
    musicControl: musicPlayer.control, getMusicStatus: musicPlayer.getStatus, stageShow, stageControl, getStageState: stage.getState, address: () => httpServer.address(), handleHttpRequest, httpServer,
  };
}
