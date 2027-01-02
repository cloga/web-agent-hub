import { STACKCHAN_MSG, encodeStackChanFrame, decodeStackChanFrame, parseXiaozhiJson, buildHelloReply, buildEmotionMessage } from './protocol.mjs';
import { createWerewolfClient } from './werewolfClient.mjs';
import {
  createWerewolfController,
  formatWerewolfSubtitlePrefix,
  buildWerewolfHudPayload,
  resolveWerewolfTtsProvider,
  canUseDirectWerewolfSpeech,
  WEREWOLF_OFFLINE_WAITING_NOTICE,
} from './werewolfBridge.mjs';
import { createCameraStreamHub } from './cameraStream.mjs';
import { createSilentCamera } from './silentCamera.mjs';
import { createVisionWatch } from './visionWatch.mjs';
import { createGameCompanion } from './gameCompanion.mjs';
import { createHardwareController, resolveFirmwareEmotion, formatUnhandledMcpError } from './deviceSpeaker.mjs';
import { cancelPhotoPose, consumePhotoPoseListenRearm, hasActivePhotoPose, hasPendingPhotoPose } from './photoPose.mjs';
import { clearPendingFoodChoice, getPendingFoodChoice, handleMiniGameNotification } from './miniGames.mjs';
import { getPendingBirthdayBlow, handleBirthdayNotification } from './birthdayMode.mjs';
import { clearPendingPlaceChoice, getPendingPlaceChoice } from './placeScenery.mjs';
import { clearRiddleMode } from './stumpedReaction.mjs';
import { createPhysicalInteraction } from './physicalInteraction.mjs';
import { createSpeakerGazeController, normalizeGazeArbitrationMode } from './speakerGaze.mjs';
import { createDoaTelemetryStore } from './doaTelemetry.mjs';
import { createDoaControlHandler } from './doaControl.mjs';
import { createDeviceHealthSampler } from './deviceHealth.mjs';
import { isContinuousListen, isListeningForTurn, deferPlaybackListening } from './playbackBargeIn.mjs';
import { AUDIO_CHANNELS, releaseDialogAfterAbort } from './audioFocus.mjs';
import { createGatewayHomeworkIntegration } from './homeworkWiring.mjs';
import { createMusicPlayer } from './musicPlayer.mjs';
import { createNeteaseMusicClient } from './neteaseMusic.mjs';
import { createBilibiliAuthClient } from './bilibiliAuth.mjs';
import { createYtdlpMediaClient } from './ytdlpMedia.mjs';
import { createMusicAssistantClient } from './musicAssistant.mjs';
import { createHomeAssistantClient } from './homeAssistant.mjs';
import { createWeatherLocation } from './weatherLocation.mjs';
import { createTvVideoRouter } from './tvVideoRouter.mjs';
import { createTvMusicRouter } from './tvMusicRouter.mjs';
import { createTvScreenRemote } from './tvScreenRemote.mjs';
import { createMusicOutputControl } from './musicOutputControl.mjs';
import { createRelayHandoffController, resolveClientRemoteAddress, resolveDeviceVisionUrl, isPublicOrProxiedRequest } from './httpHelpers.mjs';
import { PIPELINE_MODES, normalizePipelineMode, extractRequestedPipelineMode } from './pipelineMode.mjs';
import { cleanWsLogField, logDeviceClose } from './wsLiveness.mjs';
import { isExplicitWakeOrDirectCall } from './turnTrace.mjs';

function extractWsErrorCode(err) {
  const raw = typeof err?.code === 'string' && err.code.trim()
    ? err.code.trim()
    : (typeof err?.name === 'string' && err.name.trim() && err.name !== 'Error' ? err.name.trim() : 'SOCKET_ERROR');
  return raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48) || 'SOCKET_ERROR';
}

function applyDeviceEmotions(device, rawList) {
  if (!device || !Array.isArray(rawList)) return;
  const normalized = new Set();
  const limit = Math.min(rawList.length, 128);
  for (let i = 0; i < limit && normalized.size < 64; i += 1) {
    const item = rawList[i];
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase().slice(0, 32);
    if (clean) normalized.add(clean);
  }
  device.supportedEmotions = normalized;
}

export function createGatewayDeviceSession({
  options = {}, env = process.env, devices, stage, visionBuffer, sessionRouter, speechProvider, hubClient,
  werewolfClient = null, werewolfPollIntervalMs = 2000, hubUrl = '', authHeader = '', cookie = '', hostToken = '',
  cleanPublicBaseUrl = '', cleanDeviceToken = '', lanUrl = '', externalPort = 0, captureCameraOnListen = true,
  downlinkPacing = true, downlinkPrebufferFrames = 5, handoffPostTurnDelayMs = 800,
  supportsStackChanFrames, selectTargetDevices, forwardDraining, resolveTargetSession,
  deviceHealth, lanPresence, getLastHardwareSeenAt, setLastHardwareSeenAt, audioRuntime, onCapturePhoto, onListenStop, logger,
  isDraining = () => false, pendingTurnRecovery, onScreenInterrupt,
} = {}) {
  const {
    audioFocus, acquireDialogFocus, releaseDialogFocus,
    lastDiagnostics, telemetry, stopVoiceTurn,
    playback, listenMode, ambientGate, turnTrace,
    uplink, getTtsProvider, networkAlert, speakDirect, speak,
  } = audioRuntime;
  const {
    stopDeviceVad, resetContinuationState, abortDeviceAsr,
    startDeviceAsr, startAutoVad, pushUplinkAudio,
  } = uplink;

  let lastStageDeviceId = '';
  let lastStageDisconnect = '';
  function updateStageHardware(health = deviceHealth.getSnapshot(), { reachable = lanPresence.getState().hardwareReachable } = {}) {
    const preserved = options.getPreservedDevices?.() || [];
    const connected = devices.size > 0 || preserved.length > 0;
    const wifiId = health?.wifiDeviceId;
    const hasSignal = wifiId && (devices.has(wifiId) || preserved.some((device) => device?.id === wifiId)
      || (!connected && wifiId === lastStageDeviceId));
    stage.updateHardwareStatus?.({
      connected, reachable, lastSeenAt: getLastHardwareSeenAt(),
      connectionState: connected ? 'online' : lastStageDisconnect,
      wifiRssi: hasSignal ? health.wifiRssi : null,
      wifiSignal: hasSignal ? health.wifiSignal : '',
      wifiUpdatedAt: hasSignal ? health.wifiUpdatedAt : '',
    });
  }

  const visionBase = cleanPublicBaseUrl || lanUrl;
  const visionUrl = visionBase ? `${visionBase.replace(/\/+$/, '')}/vision/explain` : '';
  const persistedVolume = typeof sessionRouter.getVolume === 'function' ? sessionRouter.getVolume() : null;
  const hardwareCtrl = createHardwareController({
    initialVolume: persistedVolume !== null ? persistedVolume : (options.initialVolume ?? env.STACKCHAN_SPEAKER_VOLUME),
    devices, visionUrl, visionToken: cleanDeviceToken,
  });
  const healthSampler = createDeviceHealthSampler({
    deviceHealth, getDeviceStatus: hardwareCtrl.getDeviceStatus, devices,
    initialDelayMs: options.healthProbeInitialDelayMs, intervalMs: options.healthProbeIntervalMs,
    onSample: updateStageHardware, logger,
  });
  const silentCamera = createSilentCamera({ devices, visionBuffer, hardwareCtrl, logger });
  const cameraStream = createCameraStreamHub({
    visionBuffer, onStreamControl: silentCamera.setStageStream,
    onStateChange: (cs) => stage.updateCameraStatus?.(cs),
    stopGraceMs: options.cameraStreamStopGraceMs, attachGraceMs: options.cameraStreamAttachGraceMs, logger,
  });
  const autoVisualGaze = options.visualGazeTracking !== undefined ? options.visualGazeTracking === true : env.STACKCHAN_VISUAL_GAZE === 'true';
  const explicitGazeArbitration = normalizeGazeArbitrationMode(options.gazeArbitration ?? options.gazeArbitrationMode ?? env.STACKCHAN_GAZE_ARBITRATION);
  const doaLeadDelayMs = options.doaVisualLeadDelayMs !== undefined ? Math.max(0, Number(options.doaVisualLeadDelayMs) || 0) : 260;
  let runtimeArbitrationChanged = false;
  const doaTelemetry = options.doaTelemetry || createDoaTelemetryStore({
    ...(options.doaTelemetryMaxSamples !== undefined ? { maxSamplesPerDevice: options.doaTelemetryMaxSamples } : {}),
    ...(options.doaProbeTimeoutMs !== undefined ? { probeTimeoutMs: options.doaProbeTimeoutMs } : {}),
    logger,
  });
  const speakerGaze = createSpeakerGazeController({
    moveHead: (args) => hardwareCtrl.moveHead({ ...args, fromGaze: true }), captureSilentFrame: silentCamera.captureFrame,
    isDeviceDoaActive: (dev) => doaTelemetry.isDeviceDoaActive(dev),
    syncDoaStatus: (dev) => doaTelemetry.peekTurnDoaForGaze(dev, { hardwareCtrl }),
    enabled: options.autoGaze ?? (env.STACKCHAN_AUTO_GAZE !== 'false'),
    visualTrackingEnabled: options.visualGazeTracking ?? (env.STACKCHAN_VISUAL_GAZE !== 'false'),
    arbitrationMode: explicitGazeArbitration,
    ...(options.doaVisualMinDeltaDeg !== undefined ? { doaVisualMinDeltaDeg: options.doaVisualMinDeltaDeg } : {}),
    defaultPitch: options.gazePitch ?? env.STACKCHAN_GAZE_PITCH, idlePitch: options.gazeIdlePitch ?? env.STACKCHAN_GAZE_IDLE_PITCH, logger,
  });
  hardwareCtrl.setGazeController(speakerGaze);
  const doaControl = createDoaControlHandler({
    devices,
    hardwareCtrl,
    speakerGaze,
    doaTelemetry,
    turnTrace,
    listenMode,
    selectTargetDevices,
    onArbitrationModeChange: () => { runtimeArbitrationChanged = true; },
  });
  const shouldTriggerVisualOnListen = () => {
    const mode = speakerGaze.getArbitrationMode();
    if (mode === 'doa_only') return false;
    if (options.visualGazeTracking === false && !runtimeArbitrationChanged) return false;
    return autoVisualGaze || Boolean(explicitGazeArbitration) || runtimeArbitrationChanged;
  };

  const { getVolume } = hardwareCtrl;
  const moveHead = (args = {}) => (selectTargetDevices(args?.deviceId).length > 0 || args?.__drainForwarded || typeof options.forwardToDraining !== 'function'
    ? hardwareCtrl.moveHead(args)
    : forwardDraining('/control/move-head', args).then((r) => r || hardwareCtrl.moveHead(args)));
  const setLed = (args = {}) => (selectTargetDevices(args?.deviceId).length > 0 || args?.__drainForwarded || typeof options.forwardToDraining !== 'function'
    ? hardwareCtrl.setLed(args)
    : forwardDraining('/control/led', args).then((r) => r || hardwareCtrl.setLed(args)));
  const setVolume = (rawVolume) => {
    const res = hardwareCtrl.setVolume(rawVolume);
    if (res?.ok && typeof sessionRouter.setVolume === 'function') {
      try { sessionRouter.setVolume(res.volume); } catch (err) { logger.warn?.(`[stackchan-gateway] failed to persist volume: ${err?.message || err}`); }
    }
    return res;
  };

  function emoteMove(args = {}) {
    const { emotion = '', pan = null, tilt = null, deviceId = '' } = args;
    const targets = selectTargetDevices(deviceId);
    if (targets.length === 0) {
      if (typeof options.forwardToDraining === 'function' && !args.__drainForwarded) {
        return forwardDraining('/control/emote', args).then((r) => r || { ok: false, error: deviceId ? `Device not connected: ${deviceId}` : 'No connected StackChan devices' });
      }
      return { ok: false, error: deviceId ? `Device not connected: ${deviceId}` : 'No connected StackChan devices' };
    }
    const hasMotion = (pan !== null && pan !== undefined) || (tilt !== null && tilt !== undefined);
    for (const dev of targets) {
      if (emotion) {
        cancelPhotoPose(dev);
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
          const motion = {
            ...(pan !== null && pan !== undefined ? { pan: Number(pan) } : {}),
            ...(tilt !== null && tilt !== undefined ? { tilt: Number(tilt) } : {}),
          };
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
  const syncWerewolfHud = (game, opts = {}, targetOpts = {}) => hardwareCtrl.setWerewolfHud(buildWerewolfHudPayload(game, opts), targetOpts);
  const clearWerewolfUi = () => {
    werewolfFocusHandle?.release('unbind');
    werewolfFocusHandle = null;
    latestStageWerewolfGame = null;
    stage.updateWerewolf(null);
    syncWerewolfHud(null, { active: false });
  };
  const clearStaleWerewolfUi = () => {
    if (werewolf.isActive() && werewolf.getState()?.phase === 'finished') unbindWerewolf();
    else if (!werewolf.isActive() && stage.getState().kind === 'werewolf') clearWerewolfUi();
  };
  const syncStageWerewolf = (game) => {
    if (game?.gameId) {
      latestStageWerewolfGame = game;
      if (cameraStream.getState().streaming && cameraStream.getState().viewers === 0) cameraStream.setDesiredStreaming(false, { reason: 'werewolf_override' });
      stage.updateWerewolf(game);
      syncWerewolfHud(game);
    }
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
    onAutoUnbind: () => {
      clearWerewolfUi();
      relayHandoff.schedulePostTurn('werewolf_end');
    },
    getFocusSignal: () => audioFocus.getActiveSignal(AUDIO_CHANNELS.CONTENT),
    pollIntervalMs: werewolfPollIntervalMs,
    fatalErrorThreshold: options.werewolfFatalErrorThreshold ?? 2,
    reconnectCueCooldownMs: options.werewolfReconnectCueCooldownMs ?? 15_000,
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
    clearWerewolfUi();
    relayHandoff.schedulePostTurn('werewolf_end');
    return res;
  }

  const homework = createGatewayHomeworkIntegration({
    options, env, devices, visionBuffer, hardwareCtrl, silentCamera, speak: speakDirect, stage, audioFocus, AUDIO_CHANNELS,
    hubClient, sessionRouter, resolveTargetSession, unbindWerewolf, schedulePostTurn: (r) => relayHandoff.schedulePostTurn(r), logger,
    isGameCompanionActive: () => gameCompanion.isActive(),
  });
  const neteaseMusic = options.neteaseMusic || createNeteaseMusicClient({
    apiBaseUrl: options.neteaseApiUrl !== undefined ? options.neteaseApiUrl : env.STACKCHAN_NETEASE_API_URL,
    ...(options.neteaseAuthFile || env.STACKCHAN_NETEASE_AUTH_FILE ? { authFile: options.neteaseAuthFile || env.STACKCHAN_NETEASE_AUTH_FILE } : {}),
    ...(options.neteaseFetchImpl ? { fetchImpl: options.neteaseFetchImpl } : {}),
    logger,
  });
  const homeAssistant = options.homeAssistant || createHomeAssistantClient({
    statesCacheTtlMs: options.statesCacheTtlMs,
    baseUrl: options.haUrl !== undefined ? options.haUrl : env.STACKCHAN_HA_URL,
    token: options.haToken !== undefined ? options.haToken : env.STACKCHAN_HA_TOKEN,
    ...(options.haAuthFile || env.STACKCHAN_HA_AUTH_FILE ? { authFile: options.haAuthFile || env.STACKCHAN_HA_AUTH_FILE } : {}),
    allowedSwitches: options.haAllowedSwitches !== undefined ? options.haAllowedSwitches : env.STACKCHAN_HA_ALLOWED_SWITCHES,
    denyKeywords: options.haDenyKeywords !== undefined ? options.haDenyKeywords : env.STACKCHAN_HA_DENY_KEYWORDS,
    allowAll: options.haAllowAll !== undefined ? options.haAllowAll : env.STACKCHAN_HA_ALLOW_ALL,
    ...(options.haFetchImpl ? { fetchImpl: options.haFetchImpl } : {}),
    logger,
  });
  const weatherLocation = options.weatherLocation || createWeatherLocation({
    homeAssistant, env, logger, ...(options.weatherFetchImpl ? { fetchImpl: options.weatherFetchImpl } : {}),
  });
  const detector = homework.postureDetector;
  const visionWatch = createVisionWatch({
    camera: silentCamera, logger, analyzeVision: hubClient?.analyzeVision?.bind(hubClient),
    isGameCompanionActive: () => gameCompanion.isActive(),
    detectPosture: detector?.available && typeof detector.analyzeFrame === 'function' ? async (jpeg, signal) => {
      const { status, ok } = await detector.analyzeFrame(jpeg, { signal });
      if (status === 'away') return 'away';
      return ok && ['focused', 'slouching'].includes(status) ? 'present' : null;
    } : null,
    indicate: (device, enabled, remaining, probe, signal) => hardwareCtrl.setVisionWatchIndicator(device, enabled,
      probe ? '视觉观察 · 清晰度测试' : `视觉观察中 · 剩余 ${Math.ceil(remaining / 60)} 分 · 可说停止观察`, signal),
    onState: (state) => stage.updateVisionWatch?.(state),
    getBoundSession: () => sessionRouter.getActiveSession().sessionId,
    onSummary: async (report, opts, device, boundSession) => {
      const jobs = [];
      if (opts.speakSummary) jobs.push(speak({ text: report.spokenSummary, deviceId: device.id, skipStageSubtitle: true }));
      if (opts.postTextSummary) {
        if (typeof hubClient?.sendTurn !== 'function') throw new Error('Hub text summary unavailable');
        jobs.push(hubClient.sendTurn(boundSession, { prompt: report.reportMarkdown, executionMode: 'no_tools' }));
      }
      const results = await Promise.all(jobs);
      if (results.some((r) => r?.ok === false)) throw new Error('Vision Watch summary delivery failed');
    },
  });
  const bilibiliAuth = options.bilibiliAuth || createBilibiliAuthClient({
    ...(options.bilibiliCookiesFile || env.STACKCHAN_BILIBILI_COOKIES_FILE ? { cookiesFile: options.bilibiliCookiesFile || env.STACKCHAN_BILIBILI_COOKIES_FILE } : {}),
    ...(options.bilibiliAuthFile || env.STACKCHAN_BILIBILI_AUTH_FILE ? { authFile: options.bilibiliAuthFile || env.STACKCHAN_BILIBILI_AUTH_FILE } : {}),
    ...(options.bilibiliFetchImpl ? { fetchImpl: options.bilibiliFetchImpl } : {}),
    logger,
  });
  const ytdlpMedia = options.ytdlpMedia || createYtdlpMediaClient({
    bin: options.ytdlpBin !== undefined ? options.ytdlpBin : env.STACKCHAN_YTDLP_BIN,
    enabled: options.ytdlpEnabled !== undefined ? options.ytdlpEnabled : env.STACKCHAN_YTDLP_ENABLED,
    getBilibiliCookiesFile: () => bilibiliAuth.getCookieFilePath(),
    ...(options.ytdlpExecFileImpl ? { execFileImpl: options.ytdlpExecFileImpl } : {}),
    ...(options.musicLookupImpl ? { lookupImpl: options.musicLookupImpl } : {}),
    logger,
  });
  if (typeof ytdlpMedia.isAvailable === 'function' && ytdlpMedia.isEnabled?.()) {
    void ytdlpMedia.isAvailable().catch(() => {});
  }
  const musicAssistant = options.musicAssistant || createMusicAssistantClient({
    baseUrl: options.maUrl !== undefined ? options.maUrl : env.STACKCHAN_MA_URL,
    token: options.maToken !== undefined ? options.maToken : env.STACKCHAN_MA_TOKEN,
    ...(options.maAuthFile || env.STACKCHAN_MA_AUTH_FILE ? { authFile: options.maAuthFile || env.STACKCHAN_MA_AUTH_FILE } : {}),
    ...(options.maFetchImpl ? { fetchImpl: options.maFetchImpl } : {}),
    logger,
  });
  const musicPlayer = options.musicPlayer || createMusicPlayer({
    prefsFile: options.musicPrefsFile,
    musicDir: options.musicDir || env.STACKCHAN_MUSIC_DIR, neteaseMusic, ytdlpMedia, audioFocus, devices, pacing: downlinkPacing, prebufferFrames: downlinkPrebufferFrames,
    onStateChange: (musicState) => { stage.updateMusic?.(musicState); },
    ...(options.musicSpawnImpl ? { spawnImpl: options.musicSpawnImpl } : {}),
    ...(options.musicLookupImpl ? { lookupImpl: options.musicLookupImpl } : {}),
    logger,
  });
  const tvVideoRouter = options.tvVideoRouter || createTvVideoRouter({
    homeAssistant,
    ytdlpMedia,
    ...(options.musicLookupImpl ? { lookupImpl: options.musicLookupImpl } : {}),
    logger,
  });
  const tvMusicRouter = options.tvMusicRouter || createTvMusicRouter({
    homeAssistant, neteaseMusic, ytdlpMedia, lookupImpl: options.musicLookupImpl,
  });
  const tvScreenRemote = createTvScreenRemote({ homeAssistant, hubClient, logger });
  const musicOutput = createMusicOutputControl(musicPlayer, tvMusicRouter);
  const gameCompanion = createGameCompanion({
    ...options.gameCompanion, camera: silentCamera, hardwareCtrl, logger,
    analyzeVision: hubClient?.configured === false ? null : hubClient?.analyzeVision?.bind(hubClient),
    speakToDevice: audioRuntime.speakToDevice,
    indicate: (device, enabled, signal) => hardwareCtrl.setVisionWatchIndicator(device, enabled, null, signal),
    blockingMode: () => visionWatch.isActive() ? '视觉观察' : homework.isActive() ? '陪写作业' : null,
    isBusy: (device, { display = false } = {}) => Boolean(isListeningForTurn(device) || device.activeTurnAbort || device.continuationWatch
      || device._speakingNow || device.activeStreamSpeaker || device.replyPlayback || device.sleepTransition
      || (!display && listenMode.getState(device.id).mode === 'passive')
      || audioFocus.getForeground()?.channel === AUDIO_CHANNELS.ALERT || networkAlert.getState().alertActive
      || musicPlayer.isActive() || tvMusicRouter.getStatus().active || werewolf.isActive()),
  });
  hardwareCtrl.setGazeSuppressedCheck(() => homework.isActive());

  const relayHandoff = createRelayHandoffController({
    devices, rebootDevice: hardwareCtrl.dispatchRelayHandoffReboot,
    isBusy: () => werewolf.isActive() || homework.isActive() || musicPlayer.isActive() || visionWatch.isActive() || gameCompanion.isActive(),
    postTurnDelayMs: handoffPostTurnDelayMs, logger,
  });
  const physicalInteraction = createPhysicalInteraction({
    speakToDevice: audioRuntime.speakToDevice, stage, logger,
    isBusy: (device, event) => devices.get(device.id) !== device || device.protocolVersion === null || isDraining()
      || (event === 'fall_tipped' && (hasActivePhotoPose(device) || hasPendingPhotoPose(device) || gameCompanion.isActive(device)))
      || device.listening || device.activeTurnAbort || device.continuationWatch || device.asrSession || getPendingFoodChoice(device) || getPendingPlaceChoice(device) || getPendingBirthdayBlow(device)
      || device._speakingNow || device.activeStreamSpeaker || device.replyPlayback || device.sleepTransition
      || audioFocus.getForeground()?.channel === AUDIO_CHANNELS.ALERT || networkAlert.getState().alertActive
      || musicPlayer.isActive() || tvMusicRouter.getStatus().active || werewolf.isActive() || homework.isActive(),
  });

  function abortDeviceTurn(device, { setIdle = true, reason, onsetAt = null } = {}) {
    device.musicListenPending = false;
    physicalInteraction.interrupt(device);
    clearPendingFoodChoice(device);
    clearPendingPlaceChoice(device);
    cancelPhotoPose(device, { clearEmotion: !setIdle });
    const { activeTurnSessionId, activeTurnId, activeTurnAbort, activeStreamSpeaker } = device;
    device.bargeInProbe?.cancel();
    if (reason === 'device_abort') pendingTurnRecovery?.onAbort(device);
    if (onsetAt === null && device.replyPlayback) onsetAt = Date.now();
    if (reason === 'voice_barge_in' && audioFocus.getForeground()?.channel === AUDIO_CHANNELS.CONTENT) {
      if (werewolf.isActive()) werewolf.interruptNarration();
      acquireDialogFocus(device);
    }
    playback.stop(device); device._musicPlayToken = null; stopDeviceVad(device); resetContinuationState(device); abortDeviceAsr(device);
    device.listening = false; device.suppressAutoListenUntil = 0; device.powerTransitionUntil = 0;
    device.audioEpoch = (Number(device.audioEpoch) || 0) + 1;
    // Detach the old owners before notifying abort listeners or reopening the mic.
    device.activeTurnAbort = null; device.activeTurnSessionId = ''; device.activeTurnId = '';
    device.activeStreamSpeaker = null;
    playback.interrupt(device, onsetAt);
    void activeStreamSpeaker?.abort?.().catch((err) => logger.warn?.(`[stackchan-gateway] stream abort failed: ${err?.message || err}`));
    activeTurnAbort?.abort(Object.assign(new Error('Device turn aborted'), { code: reason }));
    lastDiagnostics.lastAbortReason = reason; lastDiagnostics.lastAbortAt = new Date().toISOString();
    logger.info?.(`[stackchan-gateway] abortDeviceTurn reason=${reason} session=${activeTurnSessionId || '-'} hadActiveTurn=${Boolean(activeTurnAbort)}`);
    if (activeTurnId) void stopVoiceTurn(activeTurnSessionId, activeTurnId);
    if (device.conn.readyState !== 'open') hardwareCtrl.stopPulse(device);
    else if (setIdle) {
      hardwareCtrl.setFeedbackState(device, 'idle');
      relayHandoff.schedulePostTurn('abort');
    }
  }

  function disconnectAudio(device, disconnect) {
    device.bargeInProbe?.cancel();
    const { activeTurnAbort, activeTurnSessionId, activeTurnId } = device;
    if (activeTurnAbort) {
      activeTurnAbort.abort(Object.assign(new Error('Device disconnected'), {
        code: 'device_disconnected', disconnectCode: disconnect?.closeCode, disconnect,
      }));
      if (activeTurnId) void stopVoiceTurn(activeTurnSessionId, activeTurnId, 'device_disconnected');
    }
    pendingTurnRecovery?.onDisconnect(device);
    device.activeTurnAbort = null; device.activeTurnSessionId = ''; device.activeTurnId = '';
    device.musicListenPending = false; device._musicPlayToken = null;
    device.listening = false; device.pipelineModeOverride = null;
    playback.stop(device); stopDeviceVad(device); resetContinuationState(device); abortDeviceAsr(device);
    hardwareCtrl.stopPulse(device); hardwareCtrl.clearDeviceMcp?.(device, 'Device disconnected');
    musicPlayer.handleDeviceDisconnect(device.id);
    releaseDialogFocus(device, 'disconnect');
  }

  const stageShow = (opts, temporary) => {
    clearStaleWerewolfUi();
    const res = stage.show(opts, temporary);
    if (res?.ok && opts?.kind === 'camera') cameraStream.setDesiredStreaming(true, { reason: 'stage_show' });
    else if (res?.ok && opts?.kind !== 'camera' && cameraStream.getState().streaming) cameraStream.setDesiredStreaming(false, { reason: 'stage_switch' });
    return res;
  };
  const stageControl = (opts) => {
    if (opts?.action === 'clear') clearStaleWerewolfUi();
    const res = stage.control(opts);
    if (res?.ok && opts?.action === 'camera_on') cameraStream.setDesiredStreaming(true, { reason: 'stage_control' });
    else if (res?.ok && (opts?.action === 'camera_off' || opts?.action === 'clear')) cameraStream.setDesiredStreaming(false, { reason: 'stage_control' });
    return res;
  };
  const stageFacade = { ...stage, show: stageShow, control: stageControl };

  function handleDeviceText(device, rawText) {
    device.lastSeenAt = new Date().toISOString();
    setLastHardwareSeenAt(device.lastSeenAt);
    const msg = parseXiaozhiJson(rawText);
    if (!msg) return;
    if (device.sleepTransition && msg.type !== 'mcp') {
      if (msg.type !== 'abort' || device.sleepTransition.closing) return;
      device.sleepTransition = null;
    }

    if (msg.type === 'hello') {
      const ap = msg.audioParams;
      const firstHello = device.protocolVersion === null;
      device.protocolVersion = msg.version;
      device.mcpSupported = Boolean(msg.features?.mcp);
      device.voiceBargeIn = msg.features?.stackchan_barge_in === true;
      if (Array.isArray(msg.features?.emotions)) applyDeviceEmotions(device, msg.features.emotions);
      if (msg.version === 1 && device.conn.url?.pathname !== '/stackChan/ws') device.usesStackChanFrames = false;
      if (ap?.format) device.audioFormat = String(ap.format).trim().toLowerCase();
      if (Number.isFinite(Number(ap?.sample_rate))) device.audioSampleRate = Number(ap.sample_rate);
      if (Number.isFinite(Number(ap?.channels))) device.audioChannels = Number(ap.channels);
      if (Number.isFinite(Number(ap?.frame_duration))) device.audioFrameDurationMs = Number(ap.frame_duration);
      if (msg.pipelineMode) {
        const requestedMode = normalizePipelineMode(msg.pipelineMode);
        if (requestedMode) device.pipelineModeOverride = requestedMode;
      }
      const helloSent = device.conn.sendJson(buildHelloReply({
        sessionId: sessionRouter.getActiveSession().sessionId || 'unbound',
        version: msg.version,
        deviceEvents: true,
        audioParams: {
          format: device.audioFormat || 'opus',
          sample_rate: device.audioSampleRate || 16000,
          channels: device.audioChannels || 1,
          frame_duration: device.audioFrameDurationMs || 60,
        },
      }));
      if (firstHello && helloSent !== false && devices.get(device.id) === device) {
        deviceHealth.recordHello?.({ deviceId: device.id });
        pendingTurnRecovery?.onHello(device);
        audioRuntime.warmDevicePhrases(device);
      }
      if (device.mcpSupported) {
        hardwareCtrl.initMcp(device, resolveDeviceVisionUrl(device.conn?.req, visionUrl, { lanUrl, externalPort }));
        hardwareCtrl.syncDevice(device); hardwareCtrl.restoreScreenOnWake?.(device);
        void Promise.resolve(hardwareCtrl.discoverMcpTools?.(device))
          .then(() => doaTelemetry.probeDeviceOnHello(device, { hardwareCtrl, speakerGaze }))
          .catch(() => {});
        cameraStream.syncConnectedDevice(device); healthSampler.scheduleOnHello(device);
      }
      if (networkAlert.getState().alertActive) networkAlert.onDeviceConnected(device);
      else hardwareCtrl.setFeedbackState(device, 'idle');
      if (werewolf.isActive()) {
        if (latestStageWerewolfGame) {
          stage.updateWerewolf(latestStageWerewolfGame, { offlineNotice: '' });
          syncWerewolfHud(latestStageWerewolfGame, {}, { deviceId: device.id });
        }
        const wwState = werewolf.getState();
        if (wwState?.isHumanTurn && wwState.phase !== 'finished' && !networkAlert.getState().alertActive) {
          hardwareCtrl.setFeedbackState(device, 'listening');
          void werewolf.onDeviceReconnected?.().catch?.((err) => {
            logger.warn?.(`[stackchan-gateway] werewolf reconnect cue failed: ${err?.message || err}`);
          });
        }
      }
    } else if (msg.type === 'session' && msg.action === 'bind') {
      const bound = sessionRouter.bindSession(msg.sessionId || msg.alias || '', { alias: msg.sessionId && msg.alias ? msg.alias : '', reason: 'device' });
      device.conn.sendJson({ type: 'session', ok: bound.ok, sessionId: bound.sessionId || '', alias: bound.alias || '', ...(bound.error ? { error: bound.error } : {}) });
    } else if (msg.type === 'listen' && msg.state === 'start') {
      if (isDraining()) return;
      if (device.activeTurnAbort && (device.capturingPhotoCount || 0) > 0) {
        logger.info?.('[stackchan-gateway] ignoring spurious listen:start during active capturePhoto');
        return;
      }
      const mode = msg.mode === 'manual' || isContinuousListen(msg.mode) ? msg.mode : device.mode;
      const continuous = isContinuousListen(mode);
      const sameMode = device.mode === mode;
      device.mode = mode;
      if (continuous) {
        if (device.powerTransitionUntil > Date.now()) return;
        if (device.suppressAutoListenUntil > Date.now()) { telemetry.postCueSuppressed += 1; return; }
        const micAlreadyOpen = device.continuationWatch && !device.continuationWatch.allowListenStart;
        if (deferPlaybackListening(device) || micAlreadyOpen || hasPendingPhotoPose(device)) return;
      }
      device.musicListenPending = false;
      const poseRearm = consumePhotoPoseListenRearm(device, mode);
      if (continuous && device.listening && sameMode) return;
      void onScreenInterrupt?.(device.id);
      physicalInteraction.interrupt(device);
      const sameReplyEnded = poseRearm || (continuous && device.activeTurnAbort && device.replyStartedFor === device.activeTurnAbort);
      if (device.bargeInProbe || device.replyPlayback || (device.activeTurnAbort && !sameReplyEnded)) abortDeviceTurn(device, { setIdle: false, reason: 'listen_start' });
      acquireDialogFocus(device); stopDeviceVad(device); resetContinuationState(device);
      device.audioChunks = []; device.audioBytes = 0; device.listening = true; device.lastVadMethod = '';
      lastDiagnostics.peakVadRms = null;
      speakerGaze.beginTurn(device.id);
      hardwareCtrl.setFeedbackState(device, 'listening', { emitEmotion: !poseRearm && !getPendingBirthdayBlow(device), preservePendingPose: sameReplyEnded });
      if (shouldTriggerVisualOnListen() && device.mcpSupported && !werewolf.isActive() && !homework.isActive()) {
        speakerGaze.scheduleTurnVisualTrack(device, {
          delayMs: doaLeadDelayMs,
          shouldStillRun: () => device.listening && !werewolf.isActive() && !homework.isActive(),
        });
      }
      if (captureCameraOnListen && supportsStackChanFrames(device)) device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
      startDeviceAsr(device);
      if (continuous) startAutoVad(device);
    } else if (msg.type === 'listen' && msg.state === 'stop') {
      device.musicListenPending = false;
      if (device.playbackWatch?.gapSignal) playback.stop(device);
      if (device.bargeInProbe && !msg.text) return device.bargeInProbe.end();
      if (msg.text && (device.bargeInProbe || device._musicPlayToken || device.activeTurnSessionId) && !isDraining()) {
        abortDeviceTurn(device, { setIdle: false, reason: 'listen_text' });
      }
      if (isDraining() ? isListeningForTurn(device) : (device.listening || !device.activeTurnAbort || msg.text)) void onListenStop(device, msg);
    } else if (msg.type === 'device_event') {
      physicalInteraction.handle(device, msg.event, msg.emotion);
    } else if (msg.type === 'mcp' && msg.payload) {
      const interaction = {
        speakToDevice: audioRuntime.speakToDevice, buildEmotionMessage, hardwareCtrl, stage, logger,
        resumeAutoListening: audioRuntime.uplink.resumeAutoListening,
      };
      if (!isDraining() && (handleBirthdayNotification(device, msg.payload, interaction)
          || handleMiniGameNotification(device, msg.payload, interaction))) return;
      const handled = hardwareCtrl.handleMcpResponse?.(device, msg.payload);
      if (!handled) { const mcpErr = formatUnhandledMcpError(msg.payload); if (mcpErr) logger.warn?.(`[stackchan-gateway] device MCP error (${device.id}): ${mcpErr}`); }
      const result = msg.payload.result;
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        if (typeof result.serverInfo?.version === 'string') {
          const ver = result.serverInfo.version.trim().slice(0, 64);
          if (ver) device.firmwareVersion = ver;
        }
        if (Array.isArray(result.capabilities?.emotions)) applyDeviceEmotions(device, result.capabilities.emotions);
        else if (result.serverInfo && result.capabilities && device.supportedEmotions === null) applyDeviceEmotions(device, []);
      }
    } else if (msg.type === 'abort' || (msg.type === 'listen' && msg.state === 'detect' && isExplicitWakeOrDirectCall(msg.text))) {
      device.powerTransitionUntil = 0;
      const isWakeAbort = msg.type === 'listen' || msg.reason === 'wake_word_detected';
      if (audioFocus.getForeground()?.channel === AUDIO_CHANNELS.CONTENT && werewolf.isActive()) werewolf.interruptNarration();
      if (isWakeAbort) { void onScreenInterrupt?.(device.id); acquireDialogFocus(device); listenMode.enterActive(device.id); }
      else audioFocus.pauseContent();
      releaseDialogAfterAbort(device, isWakeAbort, releaseDialogFocus);
      abortDeviceTurn(device, { reason: 'device_abort' });
    }
  }

  function handleDeviceBinary(device, buf) {
    device.lastSeenAt = new Date().toISOString();
    const decoded = device.usesStackChanFrames === false ? null : decodeStackChanFrame(buf);
    device.usesStackChanFrames = Boolean(decoded);
    if (!decoded || decoded.msgType === STACKCHAN_MSG.OPUS) {
      const audio = decoded ? decoded.payload : buf;
      if (isDraining() && !device.continuationWatch && !isListeningForTurn(device)) return;
      if (!playback.push(device, audio)) pushUplinkAudio(device, audio);
    } else if (decoded.msgType === STACKCHAN_MSG.JPEG) {
      visionBuffer.push(decoded.payload, { deviceId: device.id }); cameraStream.pushFrame(decoded.payload, { deviceId: device.id });
    } else if (decoded.msgType === STACKCHAN_MSG.PING) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.PONG));
    }
  }

  function handleWsConnection(conn) {
    if (conn.url.pathname === '/stage/ws') {
      stage.attachClient(conn);
      conn.on('text', (raw) => {
        if (isDraining()) return;
        const msg = parseXiaozhiJson(raw), payload = msg?.raw || msg;
        if (msg?.type === 'stage.human_action' && payload?.text && werewolf.isActive()) void werewolf.handleVoiceInput(String(payload.text)).then((res) => { if (res?.unbound) clearWerewolfUi(); });
        else if (msg?.type === 'stage.camera_control') {
          if (payload?.action === 'snapshot') void onCapturePhoto({ maxFrames: 1, timeoutMs: 8000 }).catch(() => {});
          else if (typeof payload?.enabled === 'boolean') stageControl({ action: payload.enabled ? 'camera_on' : 'camera_off' });
        } else if (msg?.type === 'stage.homework_control' && payload?.action) {
          void homework.controlHomework(payload).catch(() => {});
        } else if (msg?.type === 'stage.music_control' && payload?.action) {
          void Promise.resolve(musicOutput.control({ action: String(payload.action) }))
            .then((result) => { if (!result.ok) logger?.warn?.(`[stage] music control failed: ${result.error}`); })
            .catch((error) => logger?.warn?.(`[stage] music control failed: ${error.message}`));
        } else if (msg?.type === 'stage.vision_watch_stop') {
          void visionWatch.control({ action: 'stop' });
        }
      });
      return;
    }
    const rawPipelineMode = extractRequestedPipelineMode(conn.url, conn.req);
    const pipelineModeOverride = rawPipelineMode ? normalizePipelineMode(rawPipelineMode) : null;
    if (rawPipelineMode && !pipelineModeOverride) { conn.close(1008, `Invalid pipelineMode; expected one of: ${PIPELINE_MODES.join(', ')}`); return; }
    const id = String(conn.url.searchParams.get('deviceId') || conn.req.headers['device-id'] || conn.req.headers['x-device-id'] || '').trim() || conn.id;
    if (devices.get(id)?.sleepTransition) { conn.close(1000, 'sleep_in_progress'); return; }
    const replaced = devices.get(id);
    if (replaced) {
      void onScreenInterrupt?.(id, false);
      clearRiddleMode(replaced);
      cancelPhotoPose(replaced, { clearEmotion: true });
      physicalInteraction.disconnect(replaced); disconnectAudio(replaced, null);
      gameCompanion.disconnect(replaced); visionWatch.disconnect(replaced); silentCamera.disconnect(replaced);
    }
    const device = {
      id, conn, mode: 'manual', pipelineModeOverride, protocolVersion: null, transportRoute: isPublicOrProxiedRequest(conn.req) ? 'tunnel' : 'lan',
      interruptPhysicalFeedback: () => physicalInteraction.interrupt(device),
      onGameInteractionStart: () => { stopDeviceVad(device); abortDeviceAsr(device); resetContinuationState(device); acquireDialogFocus(device); },
      onGameInteractionFinish: () => {
        if (!device.listening) { releaseDialogFocus(device, 'mini_game'); relayHandoff.schedulePostTurn('mini_game'); }
      },
      onFeedbackEmotion: (state) => gameCompanion.onFeedbackEmotion(device, state),
      onDisplayAvailable: () => gameCompanion.onDisplayAvailable(device),
      onMusicListenReady: () => {
        if (devices.get(id) !== device || isDraining() || device.activeTurnAbort || device.replyPlayback
          || device.continuationWatch || hasPendingPhotoPose(device) || audioFocus.getForeground()
          || device.powerTransitionUntil > Date.now() || device.suppressAutoListenUntil > Date.now()) return;
        uplink.resumeAutoListening(device);
      },
      onReplyPlayback: (started, musicSignal) => {
        if (started) {
          device._musicPlayToken = null; device.listening = false;
          stopDeviceVad(device); abortDeviceAsr(device); resetContinuationState(device);
          device.audioChunks = []; device.audioBytes = 0; device.asrDebugTurn = null;
          const remainder = device.remainderOwner && device.remainderOwner === device.activeTurnAbort;
          const dialog = Boolean(!musicSignal && (device.activeTurnId || remainder) && audioFocus.getForeground()?.channel !== AUDIO_CHANNELS.ALERT);
          if (!dialog || !device.voiceBargeIn || device.bargeInProbe?.fromPlayback) device.bargeInProbe?.cancel();
          playback.start(device, musicSignal, dialog);
        } else {
          playback.stop(device);
          gameCompanion.noteDisplayChanged(device);
        }
      },
      usesStackChanFrames: conn.url.pathname === '/stackChan/ws' ? true : null,
      firmwareVersion: '', supportedEmotions: null,
      audioFormat: '', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60,
      listening: false, audioChunks: [], audioBytes: 0, uplinkFrames: 0, downlinkPackets: 0,
      lastVadReason: '', vad: null, asrSession: null, asrDeferred: false, idleFramesSinceNoSpeech: 0, lastPartialTranscript: '', lastPartialAt: 0,
      continuationWatch: null, continuationPrefix: '', continuationPrefixAt: 0, continuationCount: 0, continuationMode: false,
      dialogFocus: null, activeTurnAbort: null, activeTurnSessionId: '', activeTurnId: '', capturingPhotoCount: 0,
      lastAssistantReply: '', pendingPowerOff: null, pendingReboot: null, powerTransitionUntil: 0, sleepTransition: null, mcpTools: null,
      lastSeenAt: new Date().toISOString(),
    };
    silentCamera.disconnect(devices.get(id));
    devices.set(id, device);
    if (lastStageDeviceId === id && lastStageDisconnect === 'reconnecting') logger.info?.('[stackchan-gateway] device reconnected');
    lastStageDeviceId = id;
    lastStageDisconnect = '';
    const health = deviceHealth.recordConnect?.({ deviceId: id });
    setLastHardwareSeenAt(device.lastSeenAt);
    lanPresence.recordHardwareIp(resolveClientRemoteAddress(conn.req));
    deviceHealth.resetLanPing?.();
    updateStageHardware(health);
    clearStaleWerewolfUi();
    conn.on('text', (text) => { if (devices.get(id) === device) handleDeviceText(device, text); });
    conn.on('binary', (buf) => { if (devices.get(id) === device) handleDeviceBinary(device, buf); });
    conn.on('error', (err) => {
      const safeConnId = cleanWsLogField(conn.id, 32);
      const safeDeviceId = cleanWsLogField(id, 64);
      const errCode = extractWsErrorCode(err);
      logger.warn?.(
        `[stackchan-gateway] ws error connId=${safeConnId} deviceId=${safeDeviceId} errorCode=${errCode}`,
      );
    });
    conn.on('close', (ev = {}) => {
      clearRiddleMode(device);
      clearPendingFoodChoice(device);
      clearPendingPlaceChoice(device);
      cancelPhotoPose(device);
      physicalInteraction.disconnect(device); gameCompanion.disconnect(device); visionWatch.disconnect(device); silentCamera.disconnect(device);
      telemetry.disconnects += 1;
      device.pendingReboot = null;
      const current = devices.get(id) === device;
      const isSleep = Boolean(device.sleepTransition);
      if (current) healthSampler.clearDevice(device);
      const close = logDeviceClose(device, ev, logger);
      const snapshot = deviceHealth.recordDisconnect({ deviceId: id, ...close, isSleep });
      if (current) {
        disconnectAudio(device, { closeCode: close.code, closeInitiator: close.initiator, closeReason: close.reason });
        speakerGaze.clearDevice(id); doaTelemetry.clearDevice(id); listenMode.clearDevice(id); ambientGate.clearDevice(id);
        visionBuffer.cancelWaiters?.(id);
        devices.delete(id); void onScreenInterrupt?.(id, false);
        lastStageDeviceId = id;
        lastStageDisconnect = isSleep ? 'offline' : close.code !== 1000 ? 'reconnecting' : '';
        updateStageHardware(snapshot);
        if (devices.size === 0 && werewolf.isActive()) {
          const wwState = werewolf.getState();
          if (wwState?.isHumanTurn && wwState.phase !== 'finished') {
            logger.info?.(`[stackchan-gateway] werewolf human turn waiting for hardware reconnect gameId=${wwState.gameId || '-'}`);
            if (latestStageWerewolfGame) {
              stage.updateWerewolf(latestStageWerewolfGame, {
                offlineNotice: WEREWOLF_OFFLINE_WAITING_NOTICE,
                speakingAuthor: '系统',
                subtitle: WEREWOLF_OFFLINE_WAITING_NOTICE,
                emotion: 'sad',
              });
            } else {
              stage.updateSubtitle({ author: '系统', text: WEREWOLF_OFFLINE_WAITING_NOTICE, emotion: 'sad' });
            }
          }
        }
      }
    });
  }

  return {
    hardwareCtrl, healthSampler, cameraStream, silentCamera, speakerGaze, doaTelemetry, doaControl,
    getVolume, setVolume, moveHead, setLed, emoteMove,
    werewolf, bindWerewolf, unbindWerewolf, clearWerewolfUi, clearStaleWerewolfUi,
    homework, musicPlayer, musicOutput, neteaseMusic, bilibiliAuth, ytdlpMedia, musicAssistant, homeAssistant, weatherLocation, tvVideoRouter, tvMusicRouter, tvScreenRemote, visionWatch, gameCompanion,
    stageShow, stageControl, stageFacade,
    relayHandoff, abortDeviceTurn,
    isBusyForRecovery: (device) => musicPlayer.isActive() || tvMusicRouter.getStatus().active || werewolf.isActive()
      || gameCompanion.isActive(device) || homework.isActive() || getPendingFoodChoice(device) || getPendingPlaceChoice(device)
      || getPendingBirthdayBlow(device) || hasPendingPhotoPose(device) || device.powerTransitionUntil > Date.now()
      || audioFocus.getForeground()?.channel === AUDIO_CHANNELS.ALERT || networkAlert.getState().alertActive,
    handleDeviceText, handleDeviceBinary, handleWsConnection, updateStageHardware,
  };
}
