import { buildTtsState } from './protocol.mjs';
import { speakToDevice as deliverSpeechToDevice } from './deviceSpeaker.mjs';
import { createStreamingAsrManager } from './streamingAsr.mjs';
import { createAsrTelemetryStore } from './asrTelemetry.mjs';
import { markBargeInCapture } from './asrTurnDiagnostics.mjs';
import { createAudioDiagSampler } from './audioDiagSampler.mjs';
import { createAsrAudioCapture } from './asrAudioCapture.mjs';
import { createE2eTelemetryStore } from './e2eTelemetry.mjs';
import { createListenModeController, createTurnTraceStore } from './turnTrace.mjs';
import { createAmbientGate } from './ambientGate.mjs';
import { createSpeakerProfileStore, DEFAULT_VOICEPRINT_MIN_RMS, DEFAULT_VOICEPRINT_MIN_SCORE, buildVoiceprintSnapshot, manageVoiceprints as runManageVoiceprints } from './speakerProfile.mjs';
import { createOnnxVoiceprintExtractor } from './onnxVoiceprint.mjs';
import { createAudioFrontendFromOptions, createHighpassState } from './audioFrontend.mjs';
import { createUplinkListenController } from './continuationWatch.mjs';
import { createPlaybackBargeIn, createVoiceTurnStop } from './playbackBargeIn.mjs';
import { createBargeInGate } from './bargeInGate.mjs';
import { createAudioFocusManager, AUDIO_CHANNELS } from './audioFocus.mjs';
import { createControlSpeakCoordinator, selectPrimarySpeakTarget } from './controlSpeak.mjs';
import { createThinkingCueController } from './thinkingCue.mjs';
import { createGatewayNetworkAlert } from './networkAlert.mjs';
import { createTtsAudioCache } from './ttsAudioCache.mjs';
import { STATIC_PHRASES, OFFLINE_ALERT_PHRASES } from './staticPhrases.mjs';
import { cancelPhotoPose } from './photoPose.mjs';

export function createGatewayAudioRuntime({
  options = {},
  env = process.env,
  devices,
  stage,
  sessionRouter,
  speechProvider,
  hubClient,
  audioCodec = null,
  vad = null,
  maxAudioBytesPerUtterance = 4 * 1024 * 1024,
  captureCameraOnListen = true,
  downlinkPacing = true,
  downlinkPrebufferFrames = 5,
  supportsStackChanFrames,
  selectTargetDevices,
  forwardDraining,
  getHardwareCtrl,
  getVolume,
  setLed,
  clearStaleWerewolfUi,
  onBargeInAbort,
  onVadSpeechEnd,
  logger,
} = {}) {
  const audioFocus = createAudioFocusManager({
    onPreempt: () => {
      for (const dev of devices.values()) {
        if (!dev.sleepTransition && dev.conn?.readyState === 'open') {
          dev.interruptPhysicalFeedback?.();
          cancelPhotoPose(dev, { includePending: false, clearEmotion: true });
          dev.conn.sendJson(buildTtsState('stop'));
        }
      }
    },
    logger,
  });

  const acquireDialogFocus = (device) => {
    if (!device.dialogFocus || device.dialogFocus.getFocus() === 'none') {
      device.dialogFocus = audioFocus.acquire(AUDIO_CHANNELS.DIALOG, { owner: device.id });
    }
  };
  const releaseDialogFocus = (device, reason = 'done') => {
    device?.dialogFocus?.release(reason);
    if (device) device.dialogFocus = null;
  };

  const lastDiagnostics = {
    lastSttText: '', lastSttAt: null, lastSttBytes: 0, lastTtsPackets: 0,
    lastTtsAt: null, lastVadReason: '', lastVadRms: null, peakVadRms: null,
    lastVadMethod: '', lastVadSilenceMs: null, lastDenoiseMs: null, lastDenoiseChunks: 0,
    lastDenoiseApplied: false, lastDenoiseBackend: '', lastDenoiseMode: '', lastDenoiseDegraded: '', lastError: '',
    lastAbortReason: '', lastAbortAt: null,
    lastContinuationAt: null, lastPlaybackSuppressedAt: null, lastPlaybackSuppressedReason: '',
    lastNoiseDroppedText: '', lastNoiseDroppedAt: null, lastSpeaker: null,
    lastSttError: null, lastTtsError: null, lastTurnError: null,
  };
  const recentFiltered = [];
  const recordFiltered = (entry) => {
    recentFiltered.unshift(entry);
    if (recentFiltered.length > 15) recentFiltered.length = 15;
  };
  const snapshotLastDiagnostics = () => ({
    ...lastDiagnostics,
    lastBargeIn: lastDiagnostics.lastBargeIn ? { ...lastDiagnostics.lastBargeIn } : null,
    lastSpeaker: lastDiagnostics.lastSpeaker ? { ...lastDiagnostics.lastSpeaker } : null,
    lastSttError: lastDiagnostics.lastSttError ? { ...lastDiagnostics.lastSttError } : null,
    lastTtsError: lastDiagnostics.lastTtsError ? { ...lastDiagnostics.lastTtsError } : null,
    lastTurnError: lastDiagnostics.lastTurnError ? { ...lastDiagnostics.lastTurnError } : null,
  });

  const telemetry = {
    turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null,
    bargeIns: 0, lastBargeInStopMs: null, stopTurnRequests: 0, stopTurnErrors: 0, stopTurnFailureRate: 0, postCueSuppressed: 0,
    playbackSuppressedFrames: 0, playbackSuppressedEvents: 0, suspectedTruncations: 0,
  };
  const stopVoiceTurn = createVoiceTurnStop({ hubClient, telemetry, logger });

  const continuationCaptureEnabled = options.continuationCapture !== undefined
    ? Boolean(options.continuationCapture)
    : !['0', 'false', 'off', 'no'].includes(String(env.STACKCHAN_CONTINUATION_CAPTURE ?? 'true').trim().toLowerCase());
  const parsedMaxContMerges = Number(options.maxContinuationMerges);
  const maxContinuationMerges = Number.isFinite(parsedMaxContMerges) && parsedMaxContMerges >= 0
    ? Math.min(8, Math.floor(parsedMaxContMerges))
    : 3;

  const audioFrontend = createAudioFrontendFromOptions(options, env, logger);
  const asrAudioCapture = options.asrAudioCapture || createAsrAudioCapture({
    enabled: options.asrDebugCapture ?? (String(env.STACKCHAN_ASR_DEBUG_CAPTURE || '').trim().toLowerCase() === 'true'),
    maintain: options.asrDebugCapture !== undefined,
    logger,
  });
  const asrTelemetry = options.asrTelemetry || createAsrTelemetryStore({
    logFile: options.asrTelemetryFile ?? env.STACKCHAN_ASR_TELEMETRY_FILE ?? '',
    logger,
  });
  const audioDiagSampler = options.audioDiagSampler || createAudioDiagSampler({
    dir: options.audioDiagDir ?? env.STACKCHAN_AUDIO_DIAG_DIR ?? '',
    mode: options.audioDiagMode ?? env.STACKCHAN_AUDIO_DIAG_MODE ?? 'anomalies',
    logger,
  });
  const e2eTelemetry = options.e2eTelemetry || createE2eTelemetryStore({
    logFile: options.e2eTelemetryFile ?? env.STACKCHAN_E2E_TELEMETRY_FILE ?? '',
    logger,
  });
  const turnTrace = options.turnTrace || createTurnTraceStore({
    logFile: options.turnTraceFile ?? env.STACKCHAN_TURN_TRACE_FILE ?? '',
    maxEntries: options.turnTraceMaxEntries ?? env.STACKCHAN_TURN_TRACE_MAX_ENTRIES ?? 0,
    logger,
  });
  const activeWindowMs = options.activeWindowMs ?? env.STACKCHAN_ACTIVE_WINDOW_MS;
  const activeWindowSec = Math.max(1, Math.round((Number(activeWindowMs) || 25_000) / 1000));
  const listenMode = options.listenMode || createListenModeController({
    activeWindowMs,
    isBusy: (deviceId) => {
      const dev = devices?.get?.(deviceId);
      return Boolean(dev?.activeTurnAbort || dev?.dialogPlayback);
    },
    onActiveExpire: (deviceId) => {
      const dev = devices?.get?.(deviceId);
      if (!dev || dev.conn?.readyState !== 'open' || dev.sleepTransition || dev.activeTurnAbort || dev.replyPlayback) return;
      const hw = getHardwareCtrl?.();
      hw?.setFeedbackState?.(dev, 'silent');
      hw?.showScreenBubble?.(dev, '旁听中 · 叫小智或直接提问');
      stage?.updateSubtitle?.({ author: 'StackChan (旁听)', text: `已自动转入开放旁听（${activeWindowSec}秒无对话）`, emotion: 'neutral', session: sessionRouter?.getActiveSession?.() });
    },
  });
  const ambientGate = options.ambientGate || createAmbientGate();

  const streamingAsr = options.streamingAsrManager || createStreamingAsrManager({
    speechProvider,
    audioCodec,
    preprocessPcm16: audioFrontend.preprocessChunkPcm16,
    createChunkPreprocessState: createHighpassState,
    createStreamingDenoiseSession: audioFrontend.createStreamingDenoiseSession,
    volcengineConfig: options.volcengineAsr || null,
    ...(options.streamingAsrWebSocketImpl ? { WebSocketImpl: options.streamingAsrWebSocketImpl } : {}),
    enabled: options.streamingAsr ?? (env.STACKCHAN_STREAMING_ASR !== 'false'),
    logger,
  });

  const onnxVp = createOnnxVoiceprintExtractor({
    modelPath: options.voiceprintModelPath ?? env.STACKCHAN_VOICEPRINT_MODEL,
    enabled: options.onnxVoiceprint ?? (env.STACKCHAN_ONNX_VOICEPRINT !== 'false'),
    ...(typeof options.voiceprintLoader === 'function' ? { loader: options.voiceprintLoader } : {}),
    logger,
  });
  const parseBoundedNum = (raw, { min = -Infinity, max = Infinity } = {}) => {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === 'string' && !raw.trim()) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
  };
  const defaultMinRms = onnxVp.available ? onnxVp.minRms : DEFAULT_VOICEPRINT_MIN_RMS;
  const speakerProfiles = createSpeakerProfileStore({
    storePath: options.voiceprintStorePath ?? env.STACKCHAN_VOICEPRINT_PATH ?? '',
    gatePolicy: options.speakerGate ?? env.STACKCHAN_SPEAKER_GATE,
    minScore: onnxVp.available ? onnxVp.minScore : DEFAULT_VOICEPRINT_MIN_SCORE,
    minRms: parseBoundedNum(options.voiceprintMinRms ?? env.STACKCHAN_VOICEPRINT_MIN_RMS, { min: 1, max: 32767 }) ?? defaultMinRms,
    minMargin: parseBoundedNum(options.voiceprintMinMargin ?? env.STACKCHAN_VOICEPRINT_MIN_MARGIN, { min: 0, max: 2 }),
    externalExtractor: onnxVp.available ? onnxVp.extract : null,
    backend: onnxVp.backend,
    logger,
  });
  const manageVoiceprints = (payload = {}) => runManageVoiceprints(speakerProfiles, payload);
  const getVoiceprintSnapshot = () => buildVoiceprintSnapshot(speakerProfiles);

  const uplink = createUplinkListenController({
    audioCodec,
    audioFrontend,
    streamingAsr,
    asrAudioCapture,
    vad,
    continuationCaptureEnabled,
    maxContinuationMerges,
    maxAudioBytesPerUtterance,
    captureCameraOnListen,
    supportsStackChanFrames,
    acquireDialogFocus,
    releaseDialogFocus,
    getHardwareCtrl,
    stage,
    sessionRouter,
    lastDiagnostics,
    onVadSpeechEnd,
    logger,
  });

  const bargeInGate = createBargeInGate({
    audioCodec, audioFrontend, asrAudioCapture, streamingAsr, vad, maxAudioBytesPerUtterance,
    speakerProfiles, ambientGate, turnTrace, listenMode, uplink, onBargeInAbort, onVadSpeechEnd, logger,
  });
  const playback = createPlaybackBargeIn({
    audioCodec,
    audioFrontend,
    asrAudioCapture,
    getVolume,
    vad,
    telemetry,
    lastDiagnostics,
    logger,
    onSpeech(device, carriedChunks, onsetAt, detail) {
      if (detail?.kind === 'tts') {
        bargeInGate.start(device, carriedChunks, { onsetAt, detail });
        return;
      }
      onBargeInAbort(device, { setIdle: false, reason: 'voice_barge_in', onsetAt });
      uplink.resumeAutoListening(device, { carriedChunks });
      if (device.listening && device.audioChunks[0] === carriedChunks[0]) markBargeInCapture(device.audioChunks, detail);
    },
  });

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
    if (restoreRes?.ok) {
      logger.info?.(`[stackchan-gateway] restored persisted speech config: asr=${getAsrProvider() || '-'} tts=${getTtsProvider() || '-'} voice=${getSpeechVoice() || '(default)'} speed=${getSpeechSpeed() ?? 1} pitch=${getSpeechPitch() ?? 0}`);
    }
  }
  const voiceSettings = () => JSON.stringify([getTtsProvider(), getSpeechVoice(), getSpeechSpeed(), getSpeechPitch()]);
  const setSpeechProvider = (provider, opts = {}) => {
    if (typeof speechProvider?.setProvider !== 'function') return { ok: false, error: 'Current speech provider does not support runtime switching.' };
    const before = voiceSettings();
    const res = speechProvider.setProvider(provider, opts);
    if (res?.ok && typeof sessionRouter.setSpeechConfig === 'function') {
      try {
        sessionRouter.setSpeechConfig({
          provider: getSpeechProvider(),
          asrProvider: getAsrProvider(),
          ttsProvider: getTtsProvider(),
          voice: getSpeechVoice(),
          ...(getSpeechSpeed() !== null ? { speed: getSpeechSpeed() } : {}),
          ...(getSpeechPitch() !== null ? { pitch: getSpeechPitch() } : {}),
        });
      } catch (err) {
        logger.warn?.(`[stackchan-gateway] failed to persist speech config: ${err?.message || err}`);
      }
    }
    if (res?.ok && before !== voiceSettings()) warmDevicePhrases(firstOpenDevice());
    return res;
  };
  const getSpeedPreset = () => (typeof sessionRouter.getComputeBinding === 'function' ? (sessionRouter.getComputeBinding()?.speedPreset || '') : '');
  const setSpeedPreset = (preset) => (typeof sessionRouter.setSpeedPreset === 'function'
    ? sessionRouter.setSpeedPreset(preset)
    : { ok: false, error: 'setSpeedPreset unsupported.' });
  const getAsrCircuit = () => (typeof speechProvider?.getAsrCircuitState === 'function'
    ? speechProvider.getAsrCircuitState()
    : (typeof speechProvider?.getAsrCircuitStatus === 'function' ? speechProvider.getAsrCircuitStatus() : null));

  const thinkingCueEnabled = options.thinkingCue !== undefined
    ? Boolean(options.thinkingCue)
    : ['1', 'true', 'on', 'yes'].includes(String(env.STACKCHAN_THINKING_CUE ?? 'false').trim().toLowerCase());
  const toolCueEnabled = options.toolCue !== undefined
    ? Boolean(options.toolCue)
    : ['1', 'true', 'on', 'yes'].includes(String(env.STACKCHAN_TOOL_CUE ?? 'false').trim().toLowerCase());
  const ttsAudioCache = options.ttsAudioCache || createTtsAudioCache({
    speechProvider, audioCodec, env, logger, cacheDir: options.ttsCacheDir ?? options.offlineCueCacheDir,
  });
  const thinkingCue = options.thinkingCueController || createThinkingCueController({
    ttsAudioCache,
    speechProvider,
    audioCodec,
    downlinkPacing,
    downlinkPrebufferFrames,
    delayMs: options.thinkingCueDelayMs ?? env.STACKCHAN_THINKING_CUE_DELAY_MS,
    slowProgressCueMs: options.slowProgressCueMs ?? env.STACKCHAN_SLOW_PROGRESS_CUE_MS,
    toolWaitCueMs: options.toolWaitCueMs ?? env.STACKCHAN_TOOL_WAIT_CUE_MS,
    enabled: thinkingCueEnabled,
    toolCueEnabled,
    logger,
  });
  const firstOpenDevice = () => Array.from(devices.values()).find((d) => d?.conn?.readyState === 'open') || null;
  async function warmThinkingCues(opts = {}) {
    if (!ttsAudioCache.warming) return [];
    await speechProvider?.pendingTtsCapabilities?.();
    return thinkingCue.warmUp({ device: opts.device ?? firstOpenDevice(), volume: opts.volume ?? getVolume() });
  }

  const networkAlert = createGatewayNetworkAlert({
    options, ttsAudioCache, speechProvider, audioCodec, devices, setLed, getVolume, stage, sessionRouter, downlinkPacing, downlinkPrebufferFrames, logger,
  });
  // The existing service-activation hook runs only after rolling standby ends. Give alerts first priority.
  let activated = false;
  const otherPhrases = STATIC_PHRASES.filter(text => !Object.values(OFFLINE_ALERT_PHRASES).includes(text));
  function warmDevicePhrases(device) {
    if (!activated || !ttsAudioCache.warming || networkAlert.getState().alertActive) return;
    void warmOfflineAlertCues({ device }).catch(() => logger?.debug?.('[stackchan-tts-cache] warmup skipped'));
  }
  async function warmOfflineAlertCues(opts = {}) {
    activated = true;
    if (!ttsAudioCache.warming) return [];
    await speechProvider?.pendingTtsCapabilities?.();
    const profile = { device: opts.device ?? firstOpenDevice(), volume: opts.volume ?? getVolume() };
    const [alerts] = await Promise.all([networkAlert.warmUp(profile), ttsAudioCache.prewarm(otherPhrases, profile)]);
    return alerts;
  }

  function speakToDevice(device, text, opts = {}) {
    if (device._speakingNow) telemetry.overlaps += 1;
    const run = async () => {
      if (opts?.signal?.aborted) return { spokenSentences: 0, sentPackets: 0, ttsErrors: 0 };
      if (opts?.shouldStart && !opts.shouldStart()) return { skipped: true, spokenSentences: 0, sentPackets: 0, ttsErrors: 0 };
      if (device?.activeStreamSpeaker) {
        device.audioEpoch = (Number(device.audioEpoch) || 0) + 1;
        await device.activeStreamSpeaker.abort?.().catch(() => {});
      }
      device._speakingNow = true;
      // An interrupted physical cue must not hold the speech queue behind a slow provider.
      const interruption = opts.physicalFeedback && opts.signal ? Promise.withResolvers() : null;
      const onInterrupt = () => interruption.resolve({ spokenSentences: 0, sentPackets: 0, ttsErrors: 0 });
      if (interruption) opts.signal.addEventListener('abort', onInterrupt, { once: true });
      let playbackEpoch;
      try {
        const delivery = deliverSpeechToDevice(device, text, {
          ...opts, volume: getVolume(), speechProvider, audioCodec, ttsAudioCache, downlinkPacing, downlinkPrebufferFrames,
          hardwareCtrl: getHardwareCtrl(), lastDiagnostics, logger,
        });
        playbackEpoch = device.audioEpoch;
        if (!opts.physicalFeedback) device.activePlaybackText = String(text || '').trim();
        const res = await (interruption ? Promise.race([delivery, interruption.promise]) : delivery);
        if (res?.ttsErrors > 0) telemetry.ttsErrors += res.ttsErrors;
        return res;
      } catch (err) {
        telemetry.ttsErrors += 1;
        throw err;
      } finally {
        if (interruption) opts.signal.removeEventListener('abort', onInterrupt);
        if (device.audioEpoch === playbackEpoch && !opts.physicalFeedback) device.activePlaybackText = '';
        device._speakingNow = false;
      }
    };
    const next = (device._speakChain || Promise.resolve()).catch(() => {}).then(run);
    device._speakChain = next.catch(() => {});
    return next;
  }

  const controlSpeak = createControlSpeakCoordinator({
    audioFocus, AUDIO_CHANNELS,
    ...(options.controlSpeakDedupMs !== undefined ? { dedupWindowMs: options.controlSpeakDedupMs } : {}),
  });

  async function runSpeak(args = {}, { useAlertFocus = true } = {}) {
    const { text = '', audio = null, deviceId = '', signal = null } = args;
    const cleanText = String(text || '').trim();
    if (!cleanText && !((Buffer.isBuffer(audio) || audio instanceof Uint8Array) && audio.length > 0)) return { ok: false, error: 'text is required' };
    const targets = useAlertFocus ? selectPrimarySpeakTarget(devices, deviceId) : selectTargetDevices(deviceId);
    if (targets.length === 0) {
      const fwd = await forwardDraining('/control/speak', args);
      return fwd || { ok: false, error: deviceId ? `Device not connected: ${deviceId}` : 'No connected StackChan devices' };
    }
    const execute = async (effectiveSignal) => {
      if (useAlertFocus) for (const device of targets) device.interruptPhysicalFeedback?.();
      if (!args.skipStageSubtitle && cleanText) {
        clearStaleWerewolfUi();
        stage.updateSubtitle({ author: 'StackChan', text: cleanText, emotion: args.emotion || 'neutral', session: sessionRouter.getActiveSession() });
      }
      const results = await Promise.all(targets.map((d) => speakToDevice(d, cleanText, {
        // Only trusted internal speakToDevice callers may opt non-catalog text into persistence.
        ...args, signal: effectiveSignal, physicalFeedback: false, cacheable: false,
      })));
      return {
        ok: true,
        deviceCount: targets.length,
        deviceId: targets[0]?.id || '',
        spokenSentences: results.reduce((a, r) => a + r.spokenSentences, 0),
        sentPackets: results.reduce((a, r) => a + r.sentPackets, 0),
      };
    };
    return useAlertFocus
      ? controlSpeak.runControlSpeak({ text: cleanText, targetKey: targets[0]?.id || String(deviceId || ''), signal, execute })
      : execute(signal);
  }
  const speakDirect = (args = {}) => runSpeak(args, { useAlertFocus: false });
  const speak = (args = {}) => runSpeak(args, { useAlertFocus: true });

  return {
    audioFocus, acquireDialogFocus, releaseDialogFocus,
    lastDiagnostics, recentFiltered, recordFiltered, snapshotLastDiagnostics,
    telemetry, stopVoiceTurn,
    audioFrontend, playback, bargeInGate,
    asrTelemetry, audioDiagSampler, asrAudioCapture, e2eTelemetry, turnTrace, listenMode, ambientGate,
    streamingAsr,
    speakerProfiles, manageVoiceprints, getVoiceprintSnapshot,
    uplink,
    getSpeechProvider, getAsrProvider, getTtsProvider, getSpeechVoice, getSpeechSpeed, getSpeechPitch, setSpeechProvider, getAsrCircuit,
    getSpeedPreset, setSpeedPreset,
    thinkingCue, warmThinkingCues, ttsAudioCache,
    networkAlert, warmOfflineAlertCues, warmDevicePhrases,
    speakToDevice, speakDirect, speak,
  };
}
