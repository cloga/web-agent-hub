import { STACKCHAN_MSG, encodeStackChanFrame } from './protocol.mjs';
import { createHighpassState } from './audioFrontend.mjs';
import { createAutoListenVad, DEFAULT_SPEECH_RMS_THRESHOLD, joinContinuationTranscript } from './vad.mjs';

/**
 * Cohesive uplink listen, streaming ASR deferral, auto-VAD, and pre-TTS continuation capture controller.
 * Extracted from gateway.mjs to keep the gateway entrypoint lean and under the file-size ratchet ceiling.
 */
export function createUplinkListenController({
  audioCodec = null,
  audioFrontend,
  streamingAsr,
  vad = null,
  continuationCaptureEnabled = true,
  maxContinuationMerges = 3,
  maxAudioBytesPerUtterance = 4 * 1024 * 1024,
  captureCameraOnListen = true,
  supportsStackChanFrames,
  getHardwareCtrl,
  stage,
  sessionRouter,
  lastDiagnostics,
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

  function stopContinuationWatch(device) {
    const watch = device?.continuationWatch;
    if (!watch) return;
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
    device.continuationCount = 0;
    device.continuationMode = false;
  }

  function abortDeviceAsr(device) {
    device?.asrSession?.abort?.();
    if (device) {
      device.asrSession = null;
      device.asrDeferred = false;
      device.lastPartialTranscript = '';
      device.lastPartialAt = 0;
    }
  }

  function startDeviceAsr(device, { preservePartial = '' } = {}) {
    abortDeviceAsr(device);
    if (preservePartial) {
      device.lastPartialTranscript = String(preservePartial);
      device.lastPartialAt = Date.now();
    }
    if (streamingAsr.isAvailable()) {
      device.asrSession = streamingAsr.startSession(device, {
        onPartial: (t) => {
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
      ...(vad && typeof vad === 'object' ? vad : {}),
      ...(vadOverrides && typeof vadOverrides === 'object' ? vadOverrides : {}),
      keepListeningOnNoSpeech: true,
      logger,
      onWindowMetrics: ({ rms, method }) => {
        if (method) lastDiagnostics.lastVadMethod = String(method);
        if (typeof rms === 'number' && Number.isFinite(rms)) {
          const rounded = Math.round(rms * 10) / 10;
          lastDiagnostics.lastVadRms = rounded;
          if (lastDiagnostics.peakVadRms === null || rounded > lastDiagnostics.peakVadRms) {
            lastDiagnostics.peakVadRms = rounded;
          }
        }
      },
      onSpeechStart: () => {
        if (device.listening && !device.asrSession && device.asrDeferred) {
          device.asrDeferred = false;
          startDeviceAsr(device, { preservePartial: device.continuationPrefix || '' });
          if (device.asrSession && Array.isArray(device.audioChunks)) {
            for (const chunk of device.audioChunks) device.asrSession.pushChunk(chunk);
          }
        }
      },
      onNoSpeech: () => {
        device.lastVadReason = 'no_speech';
        lastDiagnostics.lastVadReason = 'no_speech';
        if (device.asrSession) {
          abortDeviceAsr(device);
          device.asrDeferred = true;
        }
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

  function startContinuationWatch(device, { onContinued } = {}) {
    stopContinuationWatch(device);
    if (!continuationCaptureEnabled || safeMaxMerges <= 0) return null;
    if (!device || device.mode !== 'auto' || device.conn?.readyState !== 'open') return null;
    if ((device.continuationCount || 0) >= safeMaxMerges) return null;

    const watchDevice = {
      audioFormat: device.audioFormat || 'opus',
      audioSampleRate: device.audioSampleRate || 16000,
      audioChannels: device.audioChannels || 1,
      audioFrameDurationMs: device.audioFrameDurationMs || 60,
      audioChunks: [],
      audioBytes: 0,
    };
    const watchHpState = createHighpassState();
    const baseRms = Number(vad?.speechRmsThreshold) || DEFAULT_SPEECH_RMS_THRESHOLD;
    const configuredWindow = Number(vad?.windowFrames);
    const configuredMinSpeech = Number(vad?.minSpeechFrames);
    const watch = { active: true, device: watchDevice, vad: null };
    watch.vad = createAutoListenVad({
      ...(vad && typeof vad === 'object' ? vad : {}),
      device: watchDevice,
      audioCodec,
      speechDetector: audioFrontend.createVadSession(),
      preprocessPcm16: (pcm, opts) => audioFrontend.preprocessChunkPcm16(pcm, { ...opts, state: watchHpState }),
      speechRmsThreshold: Math.max(Math.round(baseRms * 1.25), 220),
      windowFrames: Number.isFinite(configuredWindow) && configuredWindow >= 1 ? Math.min(3, Math.floor(configuredWindow)) : 3,
      minSpeechFrames: Number.isFinite(configuredMinSpeech) && configuredMinSpeech >= 1 ? Math.max(3, Math.min(4, Math.floor(configuredMinSpeech) + 1)) : 4,
      preRollFrames: 6,
      keepListeningOnNoSpeech: true,
      noSpeechTimeoutMs: 4000,
      inactivityTimeoutMs: 12_000,
      maxUtteranceMs: 30_000,
      logger,
      onSpeechStart: () => {
        if (!watch.active) return;
        const carriedChunks = watchDevice.audioChunks.slice();
        stopContinuationWatch(device);
        try {
          onContinued?.(carriedChunks);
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

  function resumeContinuationListening(device, { carriedChunks = [], prefixText = '', priorAudioMs = 0, rawPrefixChunks = null } = {}) {
    if (!device || device.mode !== 'auto' || device.conn?.readyState !== 'open') return false;
    stopDeviceVad(device);
    stopContinuationWatch(device);
    abortDeviceAsr(device);
    const useMergedRaw = Array.isArray(rawPrefixChunks)
      && rawPrefixChunks.length > 0
      && (rawPrefixChunks.length + carriedChunks.length) <= 500;
    const sourceChunks = useMergedRaw ? [...rawPrefixChunks, ...carriedChunks] : carriedChunks;
    const initialChunks = [];
    let totalBytes = 0;
    for (const chunk of sourceChunks) {
      if (!chunk || totalBytes + chunk.length > maxAudioBytesPerUtterance) break;
      initialChunks.push(chunk);
      totalBytes += chunk.length;
    }
    device.audioChunks = initialChunks;
    device.audioBytes = totalBytes;
    device.continuationCount = (device.continuationCount || 0) + 1;
    device.continuationMode = true;
    device.continuationPrefix = String(prefixText || '').trim();
    device.listening = true;
    device.activeTurnAbort = null;
    device.activeTurnSessionId = '';
    getHardwareCtrl?.()?.setFeedbackState(device, 'listening');
    if (captureCameraOnListen && supportsStackChanFrames(device)) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
    }
    startDeviceAsr(device, { preservePartial: device.continuationPrefix || '' });
    if (device.asrSession && initialChunks.length > 0) {
      for (const chunk of initialChunks) device.asrSession.pushChunk(chunk);
    }
    startAutoVad(device, {
      continuationMode: true,
      initialSpeechDurationMs: Math.max(0, Math.round(priorAudioMs || 0)),
    });
    if (initialChunks.length > 0) {
      device.vad?.onFrame();
    }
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

  function resumeAutoListening(device) {
    if (device.mode !== 'auto' || device.conn.readyState !== 'open' || device.listening) return;
    resetContinuationState(device);
    device.audioChunks = [];
    device.audioBytes = 0;
    device.listening = true;
    getHardwareCtrl?.()?.setFeedbackState(device, 'listening');
    if (captureCameraOnListen && supportsStackChanFrames(device)) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.ON_CAMERA));
    }
    startDeviceAsr(device);
    startAutoVad(device);
  }

  function pushUplinkAudio(device, payload) {
    if (device.listening && device.audioBytes + payload.length <= maxAudioBytesPerUtterance) {
      const copy = Buffer.from(payload);
      device.audioChunks.push(copy);
      device.audioBytes += copy.length;
      device.uplinkFrames = (device.uplinkFrames || 0) + 1;
      device.vad?.onFrame();
      device.asrSession?.pushChunk(copy);
      return;
    }
    const watch = device.continuationWatch;
    if (watch?.active && watch.device.audioBytes + payload.length <= maxAudioBytesPerUtterance) {
      const copy = Buffer.from(payload);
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
    startAutoVad,
    startContinuationWatch,
    resumeContinuationListening,
    resumeAutoListening,
    pushUplinkAudio,
  };
}
