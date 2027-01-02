import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createWebSocketServer } from './wsServer.mjs';
import { checkMobileWsAuth, createMobileVoiceController } from './mobileVoice.mjs';
import { resolveGatewayLivenessOptions, ROLLING_DRAIN_CLOSE_REASON } from './wsLiveness.mjs';
import { STACKCHAN_MSG, encodeStackChanFrame } from './protocol.mjs';
import { createVisionRingBuffer } from './visionBuffer.mjs';
import { normalizePhotoSamplingOptions, samplePhotoFrames } from './photoSampling.mjs';
import { createSessionRouter } from './sessionRouter.mjs';
import { createSpeechProvider } from './speech.mjs';
import { createHubClient } from './hubClient.mjs';
import { createAndroidPhoneConnector } from './androidPhoneConnector.mjs';
import { createScreenImage } from './screenImage.mjs';
import { createScreenTargets } from './screenTargets.mjs';
import { normalizeSpeakerVolume } from './speakerVolume.mjs';
import { createStageHub } from './stageHub.mjs';
import { createRoverLanBridge } from './roverLanBridge.mjs';
import { recordGatewayE2eTurn } from './e2eTelemetry.mjs';
import { createLogRingBuffer } from './logRing.mjs';
import { createLanPresenceProbe } from './lanPresence.mjs';
import { createDeviceHealthStore, extractOtaSystemInfo } from './deviceHealth.mjs';
import { createDeviceRebootController } from './deviceReboot.mjs';
import { getVoiceCommandCatalog } from './voiceCommands.mjs';
import { createGatewayAsrTurnHandler } from './gatewayAsrTurn.mjs';
import { createPendingTurnRecovery } from './pendingTurnRecovery.mjs';
import { createBackgroundTurnWatcher } from './backgroundTurnWatcher.mjs';
import { createGatewayAudioRuntime } from './gatewayAudioRuntime.mjs';
import { createGatewayDeviceSession } from './gatewayDeviceSession.mjs';
import { parseAllowedMacSet, checkStageRequestAuth, checkDeviceWsAuth, checkControlRequestAuth, createGatewayHttpHandler, getActiveOtaDownloads } from './httpHelpers.mjs';
import { computeGatewayActivity } from './supervisorProxy.mjs';
import { mergePreservedConnectedDevices } from './supervisorDrain.mjs';
import { PIPELINE_MODES, createPipelineModeController } from './pipelineMode.mjs';

export { PIPELINE_MODES };

function diagnosticLimit(raw, fallback, max) {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return Number.isFinite(n) && n !== 0 ? Math.max(1, Math.min(max, Math.floor(n))) : fallback;
}

export function createStackChanGateway(options = {}) {
  const { wsPingIntervalMs, wsMaxMissedPongs, inactivityProbeTimeoutMs, inactivityProbeAttempts } = resolveGatewayLivenessOptions(options);
  const {
    host = '127.0.0.1',
    port = 18790,
    deviceToken = '',
    controlToken = '',
    mobileToken = '',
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
    turnTimeoutMs,
    turnMaxTimeoutMs,
    turnLeaseExtendMs,
    hubClient = createHubClient({
      hubUrl,
      authHeader,
      cookie,
      hostToken,
      ...(turnTimeoutMs !== undefined ? { turnTimeoutMs } : {}),
      ...(turnMaxTimeoutMs !== undefined ? { turnMaxTimeoutMs } : {}),
      ...(turnLeaseExtendMs !== undefined ? { turnLeaseExtendMs } : {}),
      persistentPubSub: true,
    }),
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
  const { diagnostics: phoneDiagnostics, ...phoneCommands } = createAndroidPhoneConnector({
    androidPhone: options.androidPhone, androidController: options.androidController, hubClient,
  });

  const cleanDeviceToken = String(deviceToken || '').trim();
  const cleanControlToken = String(controlToken || '').trim();
  const cleanMobileToken = String(mobileToken || '').trim();
  const cleanOtaToken = String(otaToken || '').trim();
  const cleanPublicBaseUrl = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  const allowedMacSet = parseAllowedMacSet(allowedDeviceMacs);
  const stage = stageHub || createStageHub({ mediaDir: stageMediaDir });
  const devices = new Map();
  let draining = false, stopPromise;
  let lastHardwareSeenAt = '';

  const forwardDraining = (p, payload, request) => (typeof options.forwardToDraining === 'function' ? options.forwardToDraining(p, payload, request) : Promise.resolve(null));
  const supportsStackChanFrames = (device) => device?.usesStackChanFrames !== false;
  const selectTargetDevices = (deviceId = '') => {
    if (!deviceId) return Array.from(devices.values());
    const dev = devices.get(String(deviceId));
    return dev ? [dev] : [];
  };

  const { getPipelineMode, setPipelineMode: setLocalPipelineMode, getDevicePipelineMode, setDevicePipelineMode: setLocalDevicePipelineMode } = createPipelineModeController({ initialMode: pipelineMode, devices });
  const setPipelineMode = (mode, opts = {}) => {
    const res = setLocalPipelineMode(mode);
    return (!res.ok || opts?.__drainForwarded || typeof options.forwardToDraining !== 'function')
      ? res
      : forwardDraining('/control/mode', { mode: res.mode }).then(() => res);
  };
  const setDevicePipelineMode = (deviceId, mode, opts = {}) => (
    devices.has(String(deviceId || '').trim()) || opts?.__drainForwarded || typeof options.forwardToDraining !== 'function'
      ? setLocalDevicePipelineMode(deviceId, mode)
      : forwardDraining('/control/mode', { deviceId, mode }).then((r) => r || setLocalDevicePipelineMode(deviceId, mode))
  );

  const deviceHealth = options.deviceHealth || createDeviceHealthStore({ logFile: options.deviceHealthFile ?? '', logger });
  const getHardwareHealthSnapshot = () => deviceHealth.getSnapshot({
    relayUpdateState: (typeof getUpdateStatus === 'function' ? getUpdateStatus() : updateStatus)?.state || '',
  });
  const lanPresence = createLanPresenceProbe({
    getConnectedCount: () => devices.size + (typeof options.getPreservedDevices === 'function' ? (options.getPreservedDevices()?.length || 0) : 0),
    onChange: (st) => deviceSession?.updateStageHardware(undefined, { reachable: st.hardwareReachable }),
    onProbeResult: (r) => deviceHealth.recordLanPing(r),
    enabled: options.lanPresenceProbe ?? (process.env.STACKCHAN_LAN_PROBE !== 'false'),
    logger,
  });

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

  let deviceSession = null;
  let handleListenStop = null;

  const audioRuntime = createGatewayAudioRuntime({
    options, env: process.env, devices, stage, sessionRouter, speechProvider, hubClient, audioCodec, vad,
    maxAudioBytesPerUtterance, captureCameraOnListen, downlinkPacing, downlinkPrebufferFrames,
    supportsStackChanFrames, selectTargetDevices, forwardDraining,
    getHardwareCtrl: () => deviceSession.hardwareCtrl,
    getVolume: () => deviceSession.getVolume(),
    setLed: (args) => deviceSession.setLed(args),
    clearStaleWerewolfUi: () => deviceSession.clearStaleWerewolfUi(),
    onBargeInAbort: (device, opts) => deviceSession.abortDeviceTurn(device, opts),
    onVadSpeechEnd: (device, reason, meta, verified) => {
      if (device.listening) void handleListenStop(device, { type: 'listen', state: 'stop', vadReason: reason, vadMeta: meta }, null, verified);
    },
    logger,
  });

  const pendingTurnRecovery = createPendingTurnRecovery({
    ...options.pendingTurnRecovery, logger, turnTrace: audioRuntime.turnTrace, listenMode: audioRuntime.listenMode,
    getSessionId: () => sessionRouter.getActiveSession()?.sessionId,
    isBusy: (device) => draining || devices.get(device.id) !== device || getDevicePipelineMode(device) !== 'agent'
      || deviceSession.isBusyForRecovery(device),
    onResume: (device, attempt) => handleListenStop(device, {}, attempt),
  });
  deviceSession = createGatewayDeviceSession({
    options, env: process.env, devices, stage, visionBuffer, sessionRouter, speechProvider, hubClient,
    werewolfClient, werewolfPollIntervalMs, hubUrl, authHeader, cookie, hostToken,
    cleanPublicBaseUrl, cleanDeviceToken, lanUrl, externalPort, captureCameraOnListen,
    downlinkPacing, downlinkPrebufferFrames, handoffPostTurnDelayMs,
    supportsStackChanFrames, selectTargetDevices, forwardDraining, resolveTargetSession,
    deviceHealth, lanPresence,
    getLastHardwareSeenAt: () => lastHardwareSeenAt,
    setLastHardwareSeenAt: (ts) => { lastHardwareSeenAt = ts; },
    audioRuntime, pendingTurnRecovery,
    onCapturePhoto: (args) => capturePhoto(args),
    onScreenInterrupt: (id, clear) => screens.interrupt(id, clear),
    onListenStop: (device, msg) => handleListenStop(device, msg),
    isDraining: () => draining,
    logger,
  });

  const {
    audioFocus, acquireDialogFocus, releaseDialogFocus,
    lastDiagnostics, recentFiltered, recordFiltered, snapshotLastDiagnostics,
    telemetry, stopVoiceTurn, audioFrontend, asrTelemetry, audioDiagSampler, asrAudioCapture, e2eTelemetry, turnTrace, listenMode, ambientGate,
    speakerProfiles, manageVoiceprints, getVoiceprintSnapshot, uplink,
    getSpeechProvider, getAsrProvider, getTtsProvider, getSpeechVoice, getSpeechSpeed, getSpeechPitch, setSpeechProvider, getAsrCircuit,
    getSpeedPreset, setSpeedPreset, thinkingCue, warmThinkingCues, networkAlert, warmOfflineAlertCues,
    speakToDevice, speak,
  } = audioRuntime;
  const {
    hardwareCtrl, healthSampler, cameraStream, silentCamera, speakerGaze, doaTelemetry, doaControl,
    getVolume, setVolume, moveHead, setLed, emoteMove,
    werewolf, bindWerewolf, unbindWerewolf, clearWerewolfUi, clearStaleWerewolfUi,
    homework, musicPlayer, musicOutput, neteaseMusic, bilibiliAuth, ytdlpMedia, musicAssistant, homeAssistant, weatherLocation, tvVideoRouter, tvMusicRouter, tvScreenRemote, visionWatch, gameCompanion, stageShow, stageControl, stageFacade, relayHandoff, handleWsConnection,
  } = deviceSession;
  const { requestDeviceReboot, controlDeviceReboot } = createDeviceRebootController({
    devices, getPreservedDevices: options.getPreservedDevices, hardwareCtrl, deviceHealth, speakToDevice, logger,
  });

  function onOtaTelemetry(parsed, meta) {
    const info = extractOtaSystemInfo(parsed, meta);
    if (info) deviceSession.updateStageHardware(deviceHealth.recordOtaCheck(info));
  }

  async function capturePhoto(args = {}) {
    const { seconds = 15, question = '', prompt = '', sessionId = '', uploadToHub = false, deviceId = '', signal } = args;
    await screens.interrupt(selectTargetDevices(deviceId)[0]?.id ?? deviceId);
    const { maxFrames, sourceMode } = normalizePhotoSamplingOptions(args);
    const timeoutMs = Math.max(200, Math.min(12_000, Number(args.timeoutMs) || 12_000));
    let frames = [], triggeredDeviceCapture = false;
    const targets = selectTargetDevices(deviceId);
    if (targets.length === 0 && typeof options.forwardToDraining === 'function' && !args.__drainForwarded) {
      const fwd = await forwardDraining('/control/photo', args);
      if (fwd) return fwd;
    }
    frames = await samplePhotoFrames({ visionBuffer, silentCamera, cameraStream, device: targets[0], deviceId, maxFrames, sourceMode, timeoutMs, signal });
    const sampledStream = frames.length > 0;
    if (frames.length === 0 && targets.length > 0 && targets[0].mcpSupported && !signal?.aborted) {
      const startedAt = Date.now();
      targets[0].capturingPhotoCount = (targets[0].capturingPhotoCount || 0) + 1;
      try {
        triggeredDeviceCapture = hardwareCtrl.requestMcpPhoto(targets[0], question || prompt);
        if (triggeredDeviceCapture) {
          screenImage.trackExternalPreview(targets[0]);
          frames = await visionBuffer.waitForFrame(startedAt, { seconds, maxFrames, timeoutMs, deviceId: targets[0].id, signal });
        }
      } finally {
        targets[0].capturingPhotoCount = Math.max(0, (targets[0].capturingPhotoCount || 1) - 1);
      }
    }
    if (frames.length === 0 && !signal?.aborted) frames = visionBuffer.sampleFrames({ seconds, maxFrames, deviceId: targets[0]?.id || deviceId });
    if (frames.length === 0 && targets.length > 0 && !signal?.aborted && !targets[0].mcpSupported && supportsStackChanFrames(targets[0])) {
      const startedAt = Date.now();
      triggeredDeviceCapture = true;
      targets[0].capturingPhotoCount = (targets[0].capturingPhotoCount || 0) + 1;
      try {
        targets[0].conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.AIMED_TAKE_PHOTO));
        screenImage.trackExternalPreview(targets[0]);
        frames = await visionBuffer.waitForFrame(startedAt, { seconds, maxFrames, timeoutMs: Math.min(timeoutMs, 3000), deviceId: targets[0].id, signal });
      } finally {
        targets[0].capturingPhotoCount = Math.max(0, (targets[0].capturingPhotoCount || 1) - 1);
      }
    }
    const result = {
      ok: !signal?.aborted, frameCount: frames.length, triggeredDeviceCapture, sourceMode: sampledStream ? 'stream_sample' : 'single',
      ...(signal?.aborted ? { error: 'Camera capture aborted.' } : {}),
      frames: frames.map((f, index) => ({ index, ts: f.ts, size: f.size, changeScore: f.changeScore })),
    };
    if (uploadToHub || prompt) {
      const resolved = await resolveTargetSession(sessionId);
      if (!resolved.ok) return { ok: false, error: resolved.error, frameCount: frames.length };
      result.sessionId = resolved.sessionId;
      result.attachments = [];
      for (let i = 0; i < frames.length; i += 1) {
        result.attachments.push(await hubClient.uploadAttachment(resolved.sessionId, {
          buffer: frames[i].data, filename: `stackchan-frame-${frames[i].ts}-${i + 1}.jpg`, mime: 'image/jpeg',
        }));
      }
      if (prompt) {
        const cb = typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null;
        const turn = await hubClient.sendTurn(resolved.sessionId, {
          prompt: String(prompt), attachments: result.attachments, executionMode: 'readonly',
          ...(cb?.model ? { model: cb.model } : {}), ...(cb?.reasoningEffort ? { reasoningEffort: cb.reasoningEffort } : {}), ...(cb?.contextTier ? { contextTier: cb.contextTier } : {}),
        });
        result.turnId = turn.turnId;
      }
    }
    return result;
  }

  const backgroundTurnWatcher = createBackgroundTurnWatcher({
    hubClient, devices, speak, stage: stageFacade, sessionRouter, listenMode, logger,
    resumeAutoListening: (...args) => { if (!draining) uplink.resumeAutoListening(...args); },
  });

  handleListenStop = createGatewayAsrTurnHandler({
    voiceBgHandoffMs: options.voiceBgHandoffMs,
    pendingTurnRecovery, bargeInGate: audioRuntime.bargeInGate,
    captureCameraOnListen, maxKeyframesPerTurn, voicePromptHint, deepModel, downlinkPacing, downlinkPrebufferFrames,
    inactivityProbeTimeoutMs, inactivityProbeAttempts,
    ...(options.sleepDelayMs !== undefined ? { sleepDelayMs: options.sleepDelayMs } : {}),
    ...(options.timezone !== undefined ? { timezone: options.timezone } : {}),
    supportsStackChanFrames,
    stopDeviceVad: uplink.stopDeviceVad, abortDeviceAsr: uplink.abortDeviceAsr, createDeferredAsrSession: uplink.createDeferredAsrSession,
    getTurnCapture: uplink.getTurnCapture,
    acquireDialogFocus, releaseDialogFocus, resumeAutoListening: (...args) => { if (!draining) uplink.resumeAutoListening(...args); },
    startContinuationWatch: uplink.startContinuationWatch, stopContinuationWatch: uplink.stopContinuationWatch,
    resetContinuationState: uplink.resetContinuationState, computePreSttMergePlan: uplink.computePreSttMergePlan,
    resumeContinuationListening: uplink.resumeContinuationListening,
    schedulePostTurn: (reason) => relayHandoff.schedulePostTurn(reason),
    getDevicePipelineMode, getSpeechProvider, getAsrProvider, getSpeechVoice, setSpeechProvider, getSpeedPreset, setSpeedPreset, getVolume, setVolume,
    speechProvider, audioCodec, audioFrontend, asrTelemetry, audioDiagSampler, e2eTelemetry, recordGatewayE2eTurn, thinkingCue, networkAlert, backgroundTurnWatcher,
    speakerProfiles, speakerGaze, listenMode, ambientGate, turnTrace, doaTelemetry, hardwareCtrl, requestDeviceReboot, visionWatch, gameCompanion,
    stage: stageFacade, sessionRouter, hubClient, werewolf, unbindWerewolf, homework, musicOutput, neteaseMusic, homeAssistant,
    clearWerewolfUi, clearStaleWerewolfUi, audioFocus, visionBuffer,
    resolveTargetSession, speakToDevice, stopVoiceTurn, recordFiltered, lastDiagnostics, telemetry, logger,
  });

  function getStatus() {
    const stageStatus = stage.getState();
    if (/^\/stage\/(?:camera-feed|media)\/[a-f0-9]{48}\./.test(stageStatus.url)) stageStatus.url = '';
    const localDevices = Array.from(devices.values()).map((d) => ({
      deviceId: d.id, mode: d.mode, pipelineMode: getDevicePipelineMode(d), pipelineModeOverride: d.pipelineModeOverride || null,
      listenState: listenMode.getState(d.id),
      listening: d.listening, protocolVersion: d.protocolVersion ?? null, usesStackChanFrames: d.usesStackChanFrames ?? null,
      firmwareVersion: d.firmwareVersion || '', supportedEmotions: d.supportedEmotions ? Array.from(d.supportedEmotions) : [],
      audioFormat: d.audioFormat || '', audioSampleRate: d.audioSampleRate || 16000, audioFrameDurationMs: d.audioFrameDurationMs || 60,
      transportRoute: d.transportRoute || 'lan', uplinkFrames: d.uplinkFrames || 0, downlinkPackets: d.downlinkPackets || 0, lastVadReason: d.lastVadReason || '', lastSeenAt: d.lastSeenAt,
    }));
    const connectedDevices = mergePreservedConnectedDevices(
      localDevices,
      typeof options.getPreservedDevices === 'function' ? options.getPreservedDevices() : [],
      { defaultPipelineMode: getPipelineMode() },
    );
    return {
      ok: true, pipelineMode: getPipelineMode(), connectedDevices,
      lastHardwareSeenAt: lastHardwareSeenAt || connectedDevices[0]?.lastSeenAt || '', ...lanPresence.getState(),
      activeSession: sessionRouter.getActiveSession(),
      computeBinding: typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null,
      speedPreset: getSpeedPreset(),
      visionStats: visionBuffer.stats(),
      speechConfigured: Boolean(speechProvider?.configured), speechProvider: getSpeechProvider(), asrProvider: getAsrProvider(), ttsProvider: getTtsProvider(), speechVoice: getSpeechVoice(), speechSpeed: getSpeechSpeed(), speechPitch: getSpeechPitch(),
      asrCircuit: getAsrCircuit(),
      voiceprints: getVoiceprintSnapshot(), recentFiltered: recentFiltered.map((e) => ({ ...e })),
      volume: getVolume(),
      audioFrontend: audioFrontend.getStatus(),
      voiceCommands: getVoiceCommandCatalog(),
      lastDiagnostics: snapshotLastDiagnostics(),
      telemetry: { ...telemetry, lastTurn: telemetry.lastTurn ? { ...telemetry.lastTurn } : null },
      asrTelemetry: asrTelemetry.getSummary(), e2eTelemetry: e2eTelemetry.getSummary(), hardwareHealth: getHardwareHealthSnapshot(),
      cloudConnectivity: networkAlert.getState(),
      turnTrace: turnTrace.getSummary?.(), ambientGate: ambientGate.getSummary?.(), listenMode: listenMode.getSummary?.(),
      werewolf: werewolf.getState(), homework: homework.getState(), music: musicOutput.getStatus(), stage: stageStatus, cameraStream: cameraStream.getState(),
      doa: doaTelemetry.getHealthSnapshot({ devices, speakerGaze }),
      visionWatch: visionWatch.getState(),
      smartHome: homeAssistant.getStatus(),
      phone: phoneDiagnostics(),
      musicAssistant: musicAssistant.getStatus(),
      bilibili: bilibiliAuth.getAuthStatus(),
      ytdlp: ytdlpMedia.getStatus(),
      cachedFirmware: (() => {
        const c = typeof getCachedFirmware === 'function' ? getCachedFirmware() : null;
        if (!c) return null;
        return {
          version: c.version, sha256: c.sha256, size: c.size,
          ...(c.sourceCommit ? { sourceCommit: c.sourceCommit } : {}),
          ...(c.upstreamSha ? { upstreamSha: c.upstreamSha } : {}),
          ...(c.builtAt ? { builtAt: c.builtAt } : {}),
          ...(c.enabledPatches ? { enabledPatches: { ...c.enabledPatches } } : {}),
        };
      })(),
      relayRouting: relayHandoff.getState(),
      updateStatus: typeof getUpdateStatus === 'function' ? getUpdateStatus() : updateStatus,
    };
  }

  const checkStageAuth = (req, url) => checkStageRequestAuth(req, url, { controlToken: cleanControlToken, deviceToken: cleanDeviceToken, publicBaseUrl: cleanPublicBaseUrl, lanUrl });
  const checkControlAuth = (req, res) => checkControlRequestAuth(req, res, { controlToken: cleanControlToken });

  async function forwardDeviceControl(controlPath, deviceId, payload, request) {
    const preserved = options.getPreservedDevices?.() || [];
    const onBlue = deviceId ? !devices.has(deviceId) && preserved.some((dev) => dev.deviceId === deviceId) : !devices.size && preserved.length > 0;
    if (!onBlue) return null;
    const result = await forwardDraining(controlPath, payload, request);
    if (!result) throw Object.assign(new Error('Draining gateway did not respond'), { statusCode: 503 });
    return result;
  }

  function setGatewayVolume(rawVolume, { deviceId = '', __drainForwarded = false } = {}) {
    const volume = normalizeSpeakerVolume(rawVolume);
    if (volume === null) return { ok: false, error: 'Invalid speaker volume.' };
    if (deviceId !== '') {
      if (typeof deviceId !== 'string' || !deviceId.trim()) return { ok: false, error: 'Invalid deviceId.' };
      const id = deviceId.trim();
      const device = devices.get(id);
      const offline = { ok: false, error: 'Device not connected.' };
      if (!device) {
        if (__drainForwarded) return offline;
        return forwardDeviceControl('/control/volume', id, { deviceId: id, volume })
          .then((result) => result || offline);
      }
      return hardwareCtrl.syncDevice(device, volume)
        ? { ok: true, volume, syncedDevices: 1 }
        : { ok: false, error: 'Device volume control unavailable.' };
    }
    // Only the active child persists the global setting; both children sync their own sockets.
    if (__drainForwarded) return hardwareCtrl.setVolume(volume);
    const local = setVolume(volume);
    if (!local.ok || !options.getPreservedDevices?.()?.length) return local;
    return forwardDraining('/control/volume', { volume }).then((remote) => {
      if (!remote?.ok) return remote || { ok: false, error: 'Draining gateway did not respond.' };
      if (!Number.isInteger(remote.syncedDevices)) return { ok: false, error: 'Invalid volume acknowledgement.' };
      return { ...local, syncedDevices: local.syncedDevices + remote.syncedDevices };
    });
  }

  async function musicControl(payload) {
    if (!payload?.__drainForwarded) {
      const deviceId = String(payload?.deviceId || '').trim();
      const action = String(payload?.action || 'status').trim().toLowerCase();
      if (deviceId || action !== 'status' || (!tvMusicRouter.isActive() && musicPlayer.getStatus().state === 'idle')) {
        const result = await forwardDeviceControl('/control/music', deviceId, payload);
        if (result) return result;
      }
    }
    return musicOutput.control(payload);
  }

  const screenImage = createScreenImage({
    selectTargetDevices, callDeviceMcp: hardwareCtrl.callDeviceMcp, lanUrl, externalPort, logger,
    fetchAttachment: hubClient.fetchScreenAttachment,
  });
  async function showImage({ __drainForwarded, ...payload } = {}) {
    if (!__drainForwarded && !selectTargetDevices(payload.deviceId).length) {
      try {
        const result = await forwardDeviceControl('/control/show-image', payload.deviceId, payload);
        if (result?.ok === false && !result.code) return { ok: false, code: 'IMAGE_DEVICE_FAILED' };
        if (result) return result;
      } catch (err) {
        return { ok: false, code: err?.statusCode === 503 ? 'IMAGE_DEVICE_OFFLINE' : 'IMAGE_DEVICE_FAILED' };
      }
    }
    return screens.showLocalImage(payload);
  }

  const screens = createScreenTargets({
    screenImage, showImage, stage: stageFacade, homeAssistant, lanUrl, externalPort, forwardDeviceControl,
    devices, selectTargetDevices, visionBuffer, cameraStream, silentCamera, cameraSources: options.cameraSources,
    spawnImpl: options.tvCameraSpawn, verifyDelayMs: options.tvCameraVerifyDelayMs,
    fetchAttachment: hubClient.fetchScreenAttachment, logger,
  });
  const rover = createRoverLanBridge({ client: options.localRoverClient, hubUrl, controlToken: cleanControlToken, logger });
  const handleHttpRequest = createGatewayHttpHandler({
    rover,
    screenImage: { serve: screenImage.serve, showImage: screens.showLocalImage }, screens,
    getStatus, getPipelineMode, setPipelineMode, setDevicePipelineMode, pipelineModes: PIPELINE_MODES,
    isDraining: () => draining, forwardDeviceControl,
    sessionRouter, werewolf, bindWerewolf, unbindWerewolf, homework, musicOutput, neteaseMusic, homeAssistant, weatherGet: weatherLocation.weatherGet, tvVideoRouter, stage: stageFacade, speak, setSpeechProvider,
    capturePhoto, emoteMove, moveHead, setLed, setVolume: setGatewayVolume, controlDeviceReboot, speakerProfiles, asrTelemetry, asrAudioCapture, e2eTelemetry, cameraStream, doaControl, visionWatch,
    onVisionUpload: (jpeg, meta = {}) => {
      if (!silentCamera.routeUpload(jpeg, meta)) return;
      visionBuffer.push(jpeg, { deviceId: meta.deviceId || 'mcp-camera', isStreamFrame: Boolean(meta.isStreamFrame) });
      cameraStream.pushFrame(jpeg, meta);
    },
    checkStageAuth, checkControlAuth, stageAuthOpts: { controlToken: cleanControlToken, deviceToken: cleanDeviceToken, publicBaseUrl: cleanPublicBaseUrl, lanUrl },
    otaConfig: { otaToken: cleanOtaToken, allowedMacSet, publicBaseUrl: cleanPublicBaseUrl, lanUrl, host, port, deviceToken: cleanDeviceToken, version, firmwareVersion, firmwareUrl, firmwareForce, getCachedFirmware, getRelayRouting: relayHandoff.getState, onStandbyOtaRedirect: relayHandoff.clearPending, onOtaTelemetry, onOtaDownloadIdle: () => relayHandoff.schedulePostTurn('ota_download_end'), logger },
  });

  const mobileVoice = createMobileVoiceController({
    sessionRouter, hubClient, speechProvider, streamingAsr: audioRuntime.streamingAsr, audioFrontend,
    resolveTargetSession, stopVoiceTurn, e2eTelemetry, deepModel, voicePromptHint, logger, isDraining: () => draining,
  });
  const httpServer = http.createServer((req, res) => { void handleHttpRequest(req, res); });
  const wss = createWebSocketServer({
    httpServer,
    pingIntervalMs: wsPingIntervalMs,
    maxMissedPongs: wsMaxMissedPongs,
    acceptUpgrade: () => !draining,
    pathMatcher: (p) => p === '/ws' || p === '/stackChan/ws' || p === '/stage/ws' || p === '/mobile/ws' || (rover && p === '/rover/ws'),
    authenticate: (req, url) => {
      if (url.pathname === '/rover/ws') return rover.authorize(req, url);
      if (url.pathname === '/mobile/ws') return checkMobileWsAuth(req, url, { mobileToken: cleanMobileToken, controlToken: cleanControlToken });
      if (url.pathname === '/stage/ws') return checkStageAuth(req, url) ? { authenticated: true, stage: true } : false;
      return checkDeviceWsAuth(req, url, { deviceToken: cleanDeviceToken, controlToken: cleanControlToken });
    },
  });
  wss.on('connection', (conn) => {
    if (conn.url.pathname === '/rover/ws') return rover.connect(conn);
    if (conn.url.pathname === '/mobile/ws') return mobileVoice.handleWsConnection(conn);
    handleWsConnection(conn);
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

  const getActivityState = () => {
    const activity = computeGatewayActivity({
      devices, audioFocus, listenMode: draining ? null : listenMode, otaDownloads: getActiveOtaDownloads(),
      homeworkActive: homework.isActive(), werewolfActive: werewolf.isActive(), musicActive: musicPlayer.isActive(), visionWatchActive: visionWatch.isActive(),
      gameCompanionActive: gameCompanion.isActive(), screenActive: screens.isActive(),
      backgroundTurnActive: draining ? false : backgroundTurnWatcher.hasPending(),
    });
    if (mobileVoice.hasActiveTurn()) {
      activity.busy = true;
      activity.reasons.push('mobile_voice');
    }
    return activity;
  };
  const closeGateway = (reason) => new Promise((resolve) => {
    const closeReason = reason === 'rolling_drain' ? ROLLING_DRAIN_CLOSE_REASON : undefined;
    relayHandoff.stop(); lanPresence.stop(); healthSampler.stop();
    gameCompanion.destroy(); visionWatch.destroy(); cameraStream.close(); silentCamera.close(); visionBuffer.cancelWaiters?.(); homework.destroy(); musicPlayer.destroy();
    for (const dev of Array.from(devices.values())) {
      uplink.stopDeviceVad(dev); uplink.resetContinuationState(dev); uplink.abortDeviceAsr(dev); dev.listening = false;
      if (dev.activeTurnAbort) { dev.activeTurnAbort.abort(new Error('Gateway shutting down')); dev.activeTurnAbort = null; }
      releaseDialogFocus(dev, 'shutdown');
    }
    mobileVoice.closeAll(closeReason);
    wss.close({ reason: closeReason });
    pendingTurnRecovery.close();
    backgroundTurnWatcher.stop();
    devices.clear(); hardwareCtrl.stopAllPulses(); unbindWerewolf(); stage.close?.(); hubClient?.close?.();
    if (!httpServer.listening) return resolve();
    httpServer.close(() => resolve()); httpServer.closeIdleConnections?.(); httpServer.closeAllConnections?.();
  });
  const stop = ({ reason, drainTimeoutMs = 0 } = {}) => (stopPromise ??= (async () => {
    draining = true;
    await rover?.close();
    asrAudioCapture.close();
    if (reason === 'rolling_drain' && Number.isFinite(drainTimeoutMs) && drainTimeoutMs > 0) {
      const deadline = performance.now() + drainTimeoutMs;
      while (getActivityState().busy) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          logger.warn?.('[stackchan-gateway] rolling drain deadline reached with activity still in flight');
          break;
        }
        await delay(Math.min(100, remaining));
      }
    }
    await Promise.all([screens.close(), closeGateway(reason)]);
    await Promise.all([asrTelemetry.flush?.(), asrAudioCapture.flush()]);
  })());

  return {
    start, stop, getStatus,
    closeAsrAudioCapture: asrAudioCapture.close,
    getLocalAudioSettings: () => ({ ...speakerProfiles.getPersistedSettings(), volume: sessionRouter.getVolume?.() != null }),
    getActivityState,
    getDiagnostics({ sections = 'all', logLimit = 15, asrLimit = 8 } = {}) {
      const want = (key) => sections === 'all' || sections === key || (Array.isArray(sections) && (sections.includes('all') || sections.includes(key)));
      const limit = diagnosticLimit(asrLimit, 8, 30);
      const result = { ok: true };
      if (want('summary')) Object.assign(result, {
        volume: getVolume(), lastDiagnostics: snapshotLastDiagnostics(),
        telemetry: { ...telemetry, lastTurn: telemetry.lastTurn ? { ...telemetry.lastTurn } : null },
        turnTrace: turnTrace.getSummary(), ambientGate: ambientGate.getSummary(), listenMode: listenMode.getSummary?.(), cloudConnectivity: networkAlert.getState(),
      });
      if (want('audio')) Object.assign(result, { audioFrontend: audioFrontend.getStatus(), audioDiag: audioDiagSampler.getStatus() });
      if (want('asr')) Object.assign(result, {
        asrCircuit: getAsrCircuit(), asrTelemetry: { summary: asrTelemetry.getSummary(), recent: asrTelemetry.getRecent(limit) },
      });
      if (want('e2e')) {
        const { recent, lastTurn, ...summary } = e2eTelemetry.getSummary();
        result.e2eTelemetry = { summary, recent: e2eTelemetry.getRecent(limit) };
      }
      if (want('doa')) result.doaTelemetry = {
        arbitrationMode: speakerGaze.getArbitrationMode(), summary: doaTelemetry.getSummary(), recent: doaTelemetry.getRecent({ limit }),
      };
      if (want('voiceprints')) Object.assign(result, { voiceprints: getVoiceprintSnapshot(), recentFiltered: recentFiltered.map((e) => ({ ...e })) });
      if (want('hardware')) Object.assign(result, { hardwareHealth: getHardwareHealthSnapshot(), visionWatch: visionWatch.getState() });
      if (want('logs')) result.recentLogs = logRing.getRecent(diagnosticLimit(logLimit, 15, 60));
      return result;
    },
    manageVoiceprints, getSpeechProvider, setSpeechProvider, getSpeedPreset, setSpeedPreset, warmThinkingCues, warmOfflineAlertCues,
    recordHubHeartbeatResult: networkAlert.recordHeartbeatResult, getVolume, setVolume: setGatewayVolume, getPipelineMode, setPipelineMode, setDevicePipelineMode,
    setRelayRouting: relayHandoff.setRelayRouting, bindSession, bindCompute,
    speak, capturePhoto, emoteMove, moveHead, setLed, bindWerewolf, unbindWerewolf, stepWerewolf: werewolf.stepNow, getWerewolfState: werewolf.getState,
    startHomework: homework.startHomework, stopHomework: homework.stopHomework, controlHomework: homework.controlHomework, getHomeworkState: homework.getState,
    musicControl, getMusicStatus: musicOutput.getStatus, stageShow, stageControl, getStageState: stage.getState,
    smartHomeStatus: homeAssistant.getStatus, smartHomeList: homeAssistant.listDevices, smartHomeControl: homeAssistant.controlDevice,
    weatherGet: weatherLocation.weatherGet,
    showImage, screenPush: screens.push, screenCapabilities: screens.capabilities,
    tvPlayVideo: tvVideoRouter.playVideo,
    tvCaptureScreen: tvScreenRemote.captureScreen,
    tvRemoteControl: tvScreenRemote.remoteControl,
    ...phoneCommands,
    musicAssistantStatus: musicAssistant.getStatus, musicAssistantPlayers: musicAssistant.listPlayers,
    musicAssistantPlay: musicAssistant.playMedia, musicAssistantControl: musicAssistant.controlPlayer,
    neteaseStatus: () => ({ ok: true, auth: neteaseMusic.getAuthStatus() }),
    neteaseQrStart: neteaseMusic.startQrLogin,
    neteaseQrCheck: (args = {}) => neteaseMusic.checkQrLogin(args.key),
    neteaseLogout: neteaseMusic.logout,
    bilibiliStatus: () => ({ ok: true, auth: bilibiliAuth.getAuthStatus() }),
    bilibiliQrStart: bilibiliAuth.startQrLogin,
    bilibiliQrCheck: (args = {}) => bilibiliAuth.checkQrLogin(args.key),
    bilibiliCookieSet: (args = {}) => bilibiliAuth.importCookies(args.cookieText),
    bilibiliLogout: bilibiliAuth.logout,
    doaStatus: doaControl.handleGet, doaControl: doaControl.handlePost, flushDoaTelemetry: doaTelemetry.flush,
    address: () => httpServer.address(), handleHttpRequest, httpServer,
  };
}
