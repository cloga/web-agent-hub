import { STACKCHAN_MSG, encodeStackChanFrame } from './protocol.mjs';
import { createHighpassState } from './audioFrontend.mjs';
import { prepareCaptureReplay } from './asrTurnDiagnostics.mjs';
import { isBareWakeWord, isExplicitWakeOrDirectCall } from './turnTrace.mjs';
import { isPreemptingCommand } from './preemptingCommandGate.mjs';
import { isContinuousListen, deferPlaybackListening } from './playbackBargeIn.mjs';
import { cancelPhotoPose, getPoseFollowUp, hasActivePhotoPose } from './photoPose.mjs';
import {
  createAutoListenVad,
  DEFAULT_MAX_UTTERANCE_MS,
  DEFAULT_SPEECH_RMS_THRESHOLD,
  joinContinuationTranscript,
  MONOLOGUE_SPEECH_MS,
  prepareContinuationPrefix,
} from './vad.mjs';

export function takeContinuationPrefix(device, now) {
  const rawSavedPrefix = String(device.continuationPrefix || '').trim();
  const prefixAgeMs = rawSavedPrefix && device.continuationPrefixAt > 0 ? now - device.continuationPrefixAt : 0;
  const prefixDispatched = device.continuationPrefixDispatched;
  device.continuationPrefix = '';
  device.continuationPrefixAt = 0;
  device.continuationPrefixDispatched = false;
  return { rawSavedPrefix, prefixAgeMs, prefixDispatched };
}

// A false onset can consume the capture window, but new speech has a shorter merge deadline.
export function resolveContinuationInput({ transcript, savedPrefix, recoverablePrefix, isNoiseOrEmpty, overdue, parseCommand }) {
  if (!savedPrefix) return { transcript, savedPrefix: '' };
  if (isBareWakeWord(transcript) || (isNoiseOrEmpty && recoverablePrefix)) {
    return { transcript: savedPrefix, savedPrefix, recovered: true };
  }
  if (!overdue && !isExplicitWakeOrDirectCall(transcript)) {
    const cmd = parseCommand(false);
    if (!isPreemptingCommand(cmd) && cmd.command !== 'new_phase') {
      return { transcript: joinContinuationTranscript(savedPrefix, transcript), savedPrefix };
    }
  }
  return { transcript, savedPrefix: '' };
}

/**
 * Cohesive uplink listen, streaming ASR deferral, auto-VAD, and pre-TTS continuation capture controller.
 * Extracted from gateway.mjs to keep the gateway entrypoint lean and under the file-size ratchet ceiling.
 */
export function createUplinkListenController({
  audioCodec = null,
  audioFrontend,
  streamingAsr,
  asrAudioCapture = null,
  vad = null,
  continuationCaptureEnabled = true,
  maxContinuationMerges = 3,
  maxAudioBytesPerUtterance = 4 * 1024 * 1024,
  captureCameraOnListen = true,
  supportsStackChanFrames,
  acquireDialogFocus,
  releaseDialogFocus,
  getHardwareCtrl,
  stage,
  sessionRouter,
  lastDiagnostics = {},
  onVadSpeechEnd,
  logger = console,
} = {}) {
  const safeMaxMerges = Math.max(0, Math.min(8, Math.floor(Number(maxContinuationMerges) ?? 3)));

  function stopDeviceVad(device) {
    if (device?.vad) {
      device.vad.stop();
      device.vad = null;
    }
  }

  function stopContinuationWatch(device, expectedWatch = null) {
    const watch = device?.continuationWatch;
    if (!watch) return;
    if (expectedWatch && watch !== expectedWatch) return;
    watch.active = false;
    try { watch.vad?.stop?.(); } catch { /* ignore */ }
    if (watch.device) {
      watch.device.audioChunks = [];
      watch.device.audioBytes = 0;
    }
    device.continuationWatch = null;
  }

  function resetContinuationState(device) {
    stopContinuationWatch(device);
    if (!device) return;
    device.continuationPrefix = '';
    device.continuationPrefixAt = 0;
    device.continuationPrefixDispatched = false;
    device.continuationCount = 0;
    device.continuationMode = false;
  }

  function abortDeviceAsr(device) {
    device?.asrSession?.abort?.();
    if (device) {
      device.asrSession = null;
      device.asrDeferred = false;
      device.idleFramesSinceNoSpeech = 0;
      device.lastPartialTranscript = '';
      device.lastPartialAt = 0;
    }
  }

  function createDeferredAsrSession(device, chunks = [], capture = device?.asrDebugTurn) {
    if (!device || !streamingAsr?.isAvailable?.()) return null;
    const session = streamingAsr.startSession(device, {
      capture, onPartial: (t) => {
        capture?.partial(t);
        const next = String(t || '');
        const full = device.continuationPrefix ? joinContinuationTranscript(device.continuationPrefix, next) : next;
        if (full !== device.lastPartialTranscript) {
          device.lastPartialTranscript = full;
          device.lastPartialAt = Date.now();
        }
      },
    });
    if (session && Array.isArray(chunks)) {
      for (const chunk of chunks) {
        if (chunk) session.pushChunk(chunk);
      }
    }
    return session || null;
  }

  function startDeviceAsr(device, { preservePartial = '' } = {}) {
    abortDeviceAsr(device);
    const capture = device.asrDebugTurn = asrAudioCapture?.beginForChunks(device.audioChunks);
    if (preservePartial) {
      device.lastPartialTranscript = String(preservePartial);
      device.lastPartialAt = Date.now();
    }
    if (streamingAsr.isAvailable()) {
      device.asrSession = streamingAsr.startSession(device, {
        capture, onPartial: (t) => {
          capture?.partial(t);
          const next = String(t || '');
          const full = device.continuationPrefix ? joinContinuationTranscript(device.continuationPrefix, next) : next;
          if (full !== device.lastPartialTranscript) {
            device.lastPartialTranscript = full;
            device.lastPartialAt = Date.now();
          }
          stage.updateSubtitle({
            author: '我 (识别中)',
            text: full,
            emotion: 'listening',
            session: sessionRouter.getActiveSession(),
          });
        },
      });
    }
  }

  function getTurnCapture(device, chunks, streaming) {
    if (!asrAudioCapture) return null;
    const { audioFormat, audioSampleRate, audioChannels, audioFrameDurationMs } = device;
    const format = { audioFormat, audioSampleRate, audioChannels, audioFrameDurationMs };
    return asrAudioCapture.forTurn(chunks, device.asrDebugTurn, {
      streaming, prepareReplay: (eligible) => prepareCaptureReplay(eligible, format, { codec: audioCodec, audioFrontend, logger }),
    });
  }

  function startAutoVad(device, vadOverrides = null) {
    stopDeviceVad(device);
    const vadHpState = createHighpassState();
    device.vad = createAutoListenVad({
      device,
      audioCodec,
      speechDetector: audioFrontend.createVadSession(),
      getPartialTranscript: () => device.lastPartialTranscript || '',
      getPartialUpdatedAt: () => device.lastPartialAt || 0,
      preprocessPcm16: (pcm, opts) => audioFrontend.preprocessChunkPcm16(pcm, { ...opts, state: vadHpState }),
      keepListeningOnNoSpeech: true,
      ...(vad && typeof vad === 'object' ? vad : {}),
      ...(vadOverrides && typeof vadOverrides === 'object' ? vadOverrides : {}),
      logger,
      onWindowMetrics: ({ rms, method }) => {
        if (method) device.lastVadMethod = lastDiagnostics.lastVadMethod = String(method);
        if (typeof rms === 'number' && Number.isFinite(rms)) {
          const rounded = Math.round(rms * 10) / 10;
          lastDiagnostics.lastVadRms = rounded;
          if (lastDiagnostics.peakVadRms === null || rounded > lastDiagnostics.peakVadRms) {
            lastDiagnostics.peakVadRms = rounded;
          }
        }
      },
      onSpeechStart: () => {
        if (!device.listening) return;
        if (!getPoseFollowUp(device) && cancelPhotoPose(device)) getHardwareCtrl?.()?.setFeedbackState(device, 'listening');
        acquireDialogFocus?.(device);
        if (!device.asrSession && device.asrDeferred) {
          device.asrDeferred = false;
          device.idleFramesSinceNoSpeech = 0;
          startDeviceAsr(device, { preservePartial: device.continuationPrefix || '' });
          for (const chunk of device.audioChunks) device.asrSession?.pushChunk(chunk);
        }
      },
      onNoSpeech: () => {
        device.asrDebugTurn = null;
        device.lastVadReason = 'no_speech';
        lastDiagnostics.lastVadReason = 'no_speech';
        releaseDialogFocus?.(device, 'no_speech');
        if (device.asrSession) {
          abortDeviceAsr(device);
          device.asrDeferred = true;
        }
        device.idleFramesSinceNoSpeech = 0;
        device.onDisplayAvailable?.();
      },
      onSpeechEnd: (reason, meta) => {
        if (typeof meta?.silenceThresholdMs === 'number') {
          lastDiagnostics.lastVadSilenceMs = meta.silenceThresholdMs;
        }
        onVadSpeechEnd?.(device, reason, meta);
      },
    });
    device.vad.start();
  }

  function startContinuationWatch(device, { onContinued, suppressInput, allowListenStart = false } = {}) {
    stopContinuationWatch(device);
    if (!continuationCaptureEnabled) return null;
    if (!device || !isContinuousListen(device.mode) || device.conn?.readyState !== 'open') return null;
    // The budget limits concatenation, never the ability to interrupt a wait.
    const mergeLimitReached = (device.continuationCount || 0) >= safeMaxMerges;

    const watchDevice = {
      audioFormat: device.audioFormat || 'opus',
      audioSampleRate: device.audioSampleRate || 16000,
      audioChannels: device.audioChannels || 1,
      audioFrameDurationMs: device.audioFrameDurationMs || 60,
      audioChunks: [],
      audioBytes: 0,
    };
    const watchHpState = createHighpassState();
    const detector = audioFrontend.createVadSession();
    const baseRms = Number(vad?.speechRmsThreshold) || DEFAULT_SPEECH_RMS_THRESHOLD;
    const configuredWindow = Number(vad?.windowFrames);
    const explicitContRms = Number(vad?.continuationRmsThreshold);
    const explicitContMinSpeech = Number(vad?.continuationMinSpeechFrames);
    const explicitContIgnore = Number(vad?.continuationIgnoreFrames);
    // Silero already requires 250ms of speech. Only screen out distant/background
    // voices here; keep the stronger energy gate when no classifier is available.
    const defaultFloor = detector ? DEFAULT_SPEECH_RMS_THRESHOLD : Math.max(Math.round(baseRms * 1.5), 270);
    const contRmsThreshold = Number.isFinite(explicitContRms) && explicitContRms > 0
      ? Math.round(explicitContRms)
      : defaultFloor;
    const contWindowFrames = Number.isFinite(configuredWindow) && configuredWindow >= 1
      ? Math.min(3, Math.floor(configuredWindow))
      : 3;
    const contMinSpeechFrames = Number.isFinite(explicitContMinSpeech) && explicitContMinSpeech >= 1
      ? Math.floor(explicitContMinSpeech)
      : 3;
    const contIgnoreFrames = Number.isFinite(explicitContIgnore) && explicitContIgnore >= 0
      ? Math.floor(explicitContIgnore)
      : 0;
    const watch = { active: true, device: watchDevice, vad: null, ignoreFramesRemaining: contIgnoreFrames, suppressInput, allowListenStart };
    lastDiagnostics.lastContinuationReason = 'armed';
    lastDiagnostics.lastContinuationRms = null;
    lastDiagnostics.lastContinuationRmsThreshold = contRmsThreshold;
    watch.vad = createAutoListenVad({
      ...(vad && typeof vad === 'object' ? vad : {}),
      device: watchDevice,
      audioCodec,
      speechDetector: detector,
      preprocessPcm16: (pcm, opts) => audioFrontend.preprocessChunkPcm16(pcm, { ...opts, state: watchHpState }),
      speechRmsThreshold: contRmsThreshold,
      enforceMinRmsWithNeuralVad: true,
      strictSpeech: true,
      windowFrames: contWindowFrames,
      minSpeechFrames: contMinSpeechFrames,
      preRollFrames: Math.max(10, contMinSpeechFrames + 4),
      keepListeningOnNoSpeech: true,
      detectorResetMs: 45_000,
      noSpeechTimeoutMs: 4000,
      inactivityTimeoutMs: 12_000,
      maxUtteranceMs: 30_000,
      logger,
      onWindowMetrics: ({ rms, method, isSpeech, threshold }) => {
        lastDiagnostics.lastContinuationRms = rms == null ? null : Math.round(rms);
        lastDiagnostics.lastContinuationReason = isSpeech ? 'pending_speech'
          : rms == null || method === 'dtx' ? method
          : rms < threshold ? 'below_rms' : 'not_speech';
      },
      onSpeechStart: () => {
        if (!watch.active) return;
        lastDiagnostics.lastContinuationReason = 'speech_detected';
        const carriedChunks = watchDevice.audioChunks.slice();
        stopContinuationWatch(device);
        try {
          onContinued?.(carriedChunks, mergeLimitReached);
        } catch (err) {
          logger.warn?.(`[stackchan-gateway] continuation handler error: ${err?.message || err}`);
        }
      },
      onSpeechEnd: () => {},
    });
    device.continuationWatch = watch;
    watch.vad.start();
    return watch;
  }

  function computePreSttMergePlan(device, {
    rawPrefixChunks = null, carriedChunks = [], prefixText = '', fallbackPrefixText = prefixText,
  } = {}) {
    const frameMs = Math.max(10, Number(device?.audioFrameDurationMs) || 60);
    const configuredMaxUtteranceMs = Math.max(1000, Math.floor(Number(vad?.maxUtteranceMs) || DEFAULT_MAX_UTTERANCE_MS));
    const rawList = Array.isArray(rawPrefixChunks) ? rawPrefixChunks : [];
    const carriedList = Array.isArray(carriedChunks) ? carriedChunks : [];
    const combinedMs = (rawList.length + carriedList.length) * frameMs;
    const byteCount = (chunks) => chunks.reduce((sum, c) => sum + (c?.length || 0), 0);
    const withinRawBudget = rawList.length > 0
      && combinedMs <= configuredMaxUtteranceMs
      && byteCount(rawList) + byteCount(carriedList) <= maxAudioBytesPerUtterance;
    // During chained pre-STT capture the caller explicitly passes '' if only
    // an older saved prefix exists. It cannot replace this segment's audio.
    const cleanFallback = String(fallbackPrefixText || '').trim();
    const preferText = cleanFallback && rawList.length * frameMs >= MONOLOGUE_SPEECH_MS;
    const canProceed = rawList.length === 0 || withinRawBudget || Boolean(cleanFallback);
    if (!canProceed) lastDiagnostics.lastContinuationReason = 'over_budget_no_partial';
    return {
      frameMs,
      configuredMaxUtteranceMs,
      combinedMs,
      withinRawBudget,
      useMergedRaw: withinRawBudget && !preferText,
      canProceed,
      fallbackPrefixText: cleanFallback,
    };
  }

  function resumeContinuationListening(device, {
    carriedChunks = [],
    prefixText = '',
    prefixDispatched = false,
    fallbackPrefixText,
    priorAudioMs = 0,
    rawPrefixChunks = null,
  } = {}) {
    if (!device || device.sleepTransition || !isContinuousListen(device.mode) || device.conn?.readyState !== 'open') return false;
    const plan = computePreSttMergePlan(device, { rawPrefixChunks, carriedChunks, prefixText, fallbackPrefixText });
    if (!plan.canProceed) return false;

    stopDeviceVad(device);
    stopContinuationWatch(device);
    abortDeviceAsr(device);

    const { useMergedRaw } = plan;
    const sourceChunks = useMergedRaw ? [...rawPrefixChunks, ...carriedChunks] : carriedChunks;
    const initialChunks = [];
    let totalBytes = 0;
    for (const chunk of sourceChunks) {
      if (!chunk || totalBytes + chunk.length > maxAudioBytesPerUtterance) break;
      initialChunks.push(chunk);
      totalBytes += chunk.length;
    }
    const effectivePrefix = prepareContinuationPrefix(useMergedRaw ? prefixText : (plan.fallbackPrefixText || prefixText));
    const carriedMs = carriedChunks.length * plan.frameMs;
    const remainingMaxUtteranceMs = useMergedRaw
      ? Math.max(2000, plan.configuredMaxUtteranceMs - plan.combinedMs)
      : plan.configuredMaxUtteranceMs;

    device.audioChunks = initialChunks;
    device.audioBytes = totalBytes;
    lastDiagnostics.lastContinuationReason = useMergedRaw ? 'merged_audio' : 'merged_text';
    device.continuationCount = (device.continuationCount || 0) + 1;
    device.continuationMode = true;
    device.continuationPrefix = effectivePrefix;
    device.continuationPrefixAt = effectivePrefix ? Date.now() : 0;
    device.continuationPrefixDispatched = prefixDispatched;
    device.idleFramesSinceNoSpeech = 0;
    device.listening = true;
    device.activeTurnAbort = null;
    device.activeTurnSessionId = '';
    device.activeTurnId = '';
    device.suppressAutoListenUntil = 0;
    acquireDialogFocus?.(device);
    getHardwareCtrl?.()?.setFeedbackState(device, 'listening', { emitEmotion: !getPoseFollowUp(device) });
    if (captureCameraOnListen && supportsStackChanFrames(device)) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
    }
    startDeviceAsr(device, { preservePartial: device.continuationPrefix || '' });
    if (device.asrSession && initialChunks.length > 0) {
      for (const chunk of initialChunks) device.asrSession.pushChunk(chunk);
    }
    // Continuation watcher has already verified speech on carriedChunks; mark speechDetected=true and
    // start checkedIndex past initialChunks so historical prefix/pre-roll frames are never diluted or trimmed.
    startAutoVad(device, {
      continuationMode: true,
      initialSpeechDetected: true,
      initialCheckedIndex: initialChunks.length,
      initialSpeechDurationMs: Math.max(0, Math.round(priorAudioMs || 0)) + carriedMs,
      maxUtteranceMs: remainingMaxUtteranceMs,
    });
    if (device.continuationPrefix) {
      stage.updateSubtitle({
        author: '我 (继续说…)',
        text: `${device.continuationPrefix}…`,
        emotion: 'listening',
        session: sessionRouter.getActiveSession(),
      });
    }
    return true;
  }

  function resumeAutoListening(device, { carriedChunks = [], feedbackState = 'listening' } = {}) {
    if (device.sleepTransition || !isContinuousListen(device.mode) || device.conn.readyState !== 'open' || device.listening) return;
    if (!carriedChunks.length) releaseDialogFocus?.(device, 'awaiting_speech');
    if (deferPlaybackListening(device)) return;
    resetContinuationState(device);
    device.audioChunks = [];
    device.lastVadMethod = '';
    device.audioBytes = 0;
    for (const chunk of carriedChunks) {
      if (device.audioBytes + chunk.length > maxAudioBytesPerUtterance) break;
      device.audioChunks.push(chunk);
      device.audioBytes += chunk.length;
    }
    device.idleFramesSinceNoSpeech = 0;
    device.listening = true;
    const carried = device.audioChunks.length;
    if (carried) acquireDialogFocus?.(device);
    getHardwareCtrl?.()?.setFeedbackState(device, feedbackState || 'listening', { emitEmotion: !getPoseFollowUp(device) && (carried > 0 || !hasActivePhotoPose(device)) });
    if (captureCameraOnListen && supportsStackChanFrames(device)) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
    }
    startDeviceAsr(device);
    for (const chunk of device.audioChunks) device.asrSession?.pushChunk(chunk);
    startAutoVad(device, carried ? {
      initialSpeechDetected: true,
      initialCheckedIndex: carried,
      initialSpeechDurationMs: carried * device.audioFrameDurationMs,
    } : null);
  }

  function pushUplinkAudio(device, payload) {
    if (device.listening && device.audioBytes + payload.length <= maxAudioBytesPerUtterance) {
      const copy = Buffer.from(payload);
      asrAudioCapture?.noteChunk(copy);
      device.audioChunks.push(copy);
      device.audioBytes += copy.length;
      device.uplinkFrames = (device.uplinkFrames || 0) + 1;
      if (device.asrDeferred) {
        device.idleFramesSinceNoSpeech = (device.idleFramesSinceNoSpeech || 0) + 1;
      }
      device.vad?.onFrame();
      device.asrSession?.pushChunk(copy);
      return;
    }
    const watch = device.continuationWatch;
    if (watch?.active && watch.device.audioBytes + payload.length <= maxAudioBytesPerUtterance) {
      if (watch.suppressInput?.()) return;
      if (watch.ignoreFramesRemaining > 0) {
        watch.ignoreFramesRemaining -= 1;
        return;
      }
      const copy = Buffer.from(payload);
      asrAudioCapture?.noteChunk(copy);
      watch.device.audioChunks.push(copy);
      watch.device.audioBytes += copy.length;
      device.uplinkFrames = (device.uplinkFrames || 0) + 1;
      watch.vad?.onFrame();
    }
  }

  return {
    stopDeviceVad,
    stopContinuationWatch,
    resetContinuationState,
    abortDeviceAsr,
    startDeviceAsr,
    getTurnCapture,
    createDeferredAsrSession,
    startAutoVad,
    startContinuationWatch,
    computePreSttMergePlan,
    resumeContinuationListening,
    resumeAutoListening,
    pushUplinkAudio,
  };
}
