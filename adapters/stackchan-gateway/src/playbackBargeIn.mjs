import { FOCUS_STATES } from './audioFocus.mjs';
import { createHighpassState } from './audioFrontend.mjs';
import { buildTtsState } from './protocol.mjs';
import { createAutoListenVad, DEFAULT_SPEECH_RMS_THRESHOLD } from './vad.mjs';

export const isContinuousListen = (mode) => mode === 'auto' || mode === 'realtime';

export function isListeningForTurn(device) {
  return Boolean(device.listening && (
    !isContinuousListen(device.mode)
    || device.dialogFocus?.getFocus?.() === FOCUS_STATES.FOREGROUND
    || device.vad?.hasSpeech?.()
    || (device.asrSession && !device.asrDeferred)
  ));
}

export function createPlaybackBargeIn({ audioCodec, audioFrontend, asrAudioCapture, vad, telemetry, lastDiagnostics, logger, onSpeech }) {
  function stop(device) {
    device.playbackWatch?.vad.stop();
    device.playbackWatch = null;
    device.replyPlayback = false;
    device.playbackCaptureGrant = null;
  }

  function start(device) {
    stop(device);
    device.replyPlayback = true;
    device.replyStartedFor = device.activeTurnAbort;
    device.playbackSuppressionReported = false;
    if (device.voiceBargeIn && device.mode === 'realtime') device.playbackCaptureGrant = asrAudioCapture?.begin();
  }

  function push(device, payload) {
    if (!device.replyPlayback) return false;
    // Energy and VAD cannot tell a speaker from its own TTS without an echo reference.
    const reason = !device.voiceBargeIn ? 'device_aec_unavailable' : device.mode !== 'realtime' ? 'not_realtime' : device.sleepTransition ? 'sleep_transition' : '';
    if (reason) {
      device.playbackSuppressedFrames = (device.playbackSuppressedFrames || 0) + 1;
      if (telemetry) telemetry.playbackSuppressedFrames = (telemetry.playbackSuppressedFrames || 0) + 1;
      if (lastDiagnostics && (!device.playbackSuppressionReported || lastDiagnostics.lastPlaybackSuppressedReason !== reason)) {
        lastDiagnostics.lastPlaybackSuppressedAt = new Date().toISOString();
        lastDiagnostics.lastPlaybackSuppressedReason = reason;
      }
      if (!device.playbackSuppressionReported) {
        device.playbackSuppressionReported = true;
        if (telemetry) telemetry.playbackSuppressedEvents = (telemetry.playbackSuppressedEvents || 0) + 1;
        logger?.warn?.(`[stackchan-gateway] playback uplink suppressed: ${reason}`);
      }
      return true;
    }
    if (!device.playbackWatch) {
      const input = {
        audioFormat: device.audioFormat,
        audioSampleRate: device.audioSampleRate,
        audioChannels: device.audioChannels,
        audioFrameDurationMs: device.audioFrameDurationMs,
        audioChunks: [],
      };
      const frameMs = Math.max(10, Number(input.audioFrameDurationMs) || 60);
      const hp = createHighpassState();
      const watch = { times: new WeakMap(), input };
      watch.vad = createAutoListenVad({
        device: input,
        audioCodec,
        speechDetector: audioFrontend.createVadSession(),
        preprocessPcm16: (pcm, opts) => audioFrontend.preprocessChunkPcm16(pcm, { ...opts, state: hp }),
        speechRmsThreshold: Math.max(350, 2 * (Number(vad?.speechRmsThreshold) || DEFAULT_SPEECH_RMS_THRESHOLD)),
        enforceMinRmsWithNeuralVad: true,
        strictSpeech: true,
        windowFrames: Math.ceil(120 / frameMs),
        minSpeechFrames: Math.ceil(360 / frameMs),
        preRollFrames: Math.ceil(500 / frameMs),
        keepListeningOnNoSpeech: true,
        logger,
        onSpeechStart: ({ firstSpeechChunk }) => {
          if (device.playbackWatch !== watch || !device.replyPlayback) return;
          const first = input.audioChunks.indexOf(firstSpeechChunk);
          const carried = input.audioChunks.slice(Math.max(0, first - Math.ceil(120 / frameMs)));
          onSpeech(device, carried, watch.times.get(firstSpeechChunk) ?? Date.now(), device.playbackCaptureGrant?.fork());
        },
        onSpeechEnd() {},
      });
      device.playbackWatch = watch;
      watch.vad.start();
    }
    const watch = device.playbackWatch;
    const chunk = Buffer.from(payload);
    watch.times.set(chunk, Date.now());
    watch.input.audioChunks.push(chunk);
    // Discard an unbounded decode backlog instead of triggering from stale audio.
    if (watch.input.audioChunks.length > Math.ceil(1500 / Math.max(10, Number(device.audioFrameDurationMs) || 60))) {
      watch.vad.stop();
      device.playbackWatch = null;
    } else {
      watch.vad.onFrame();
    }
    return true;
  }

  function interrupt(device, onsetAt) {
    if (device.conn.readyState !== 'open') return;
    device.conn.sendJson({ ...buildTtsState('stop'), ...(device.voiceBargeIn ? { interrupt: true } : {}) });
    if (onsetAt !== null) {
      telemetry.bargeIns += 1;
      telemetry.lastBargeInStopMs = Math.max(0, Date.now() - onsetAt);
    }
  }

  return { start, stop, push, interrupt };
}

export function createVoiceTurnStop({ hubClient, telemetry, logger }) {
  return async (sessionId, turnId, reason = 'voice_barge_in') => {
    if (!sessionId || !turnId || typeof hubClient?.stopTurn !== 'function') return;
    telemetry.stopTurnRequests += 1;
    try {
      await hubClient.stopTurn(sessionId, { turnId, reason });
    } catch (err) {
      telemetry.stopTurnErrors += 1;
      logger.warn?.(`[stackchan-gateway] stopTurn (${reason}) failed: ${err?.message || err}`);
    } finally {
      telemetry.stopTurnFailureRate = telemetry.stopTurnErrors / telemetry.stopTurnRequests;
    }
  };
}
