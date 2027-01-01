import { FOCUS_STATES } from './audioFocus.mjs';
import { createHighpassState } from './audioFrontend.mjs';
import { buildTtsState } from './protocol.mjs';
import { createAutoListenVad, DEFAULT_SPEECH_RMS_THRESHOLD } from './vad.mjs';

export const isContinuousListen = (mode) => mode === 'auto' || mode === 'realtime';

function suppressionReason(device) {
  if (device.voiceBargeIn !== true) return 'device_aec_unavailable';
  if (!isContinuousListen(device.mode)) return 'not_realtime';
  return device.sleepTransition ? 'sleep_transition' : '';
}

export function deferPlaybackListening(device) {
  const musicActive = device.musicStreamSignal?.aborted === false;
  if (musicActive) device.musicListenPending = true;
  return musicActive || device.replyPlayback;
}

function clearWatch(device) {
  device.playbackWatch?.vad.stop();
  device.playbackWatch = null;
}

function pendingMusic(device) {
  return device.musicListenPending && device.musicStreamSignal?.aborted === false;
}

// A run spans first-packet preparation, retries and automatic track selection.
// A stop can happen while the next URL lookup is still pending, so don't wait
// for the lookup to settle. Let a synchronous replacement claim ownership first.
export function bindMusicStream(device, signal) {
  if (device.playbackWatch?.gapSignal) clearWatch(device);
  device.musicStreamSignal = signal;
  if (device.listening && isContinuousListen(device.mode)) device.musicListenPending = true;
  function finish() {
    if (device.musicStreamSignal !== signal) return;
    if (device.playbackWatch?.gapSignal === signal) clearWatch(device);
    device.musicStreamSignal = null;
    if (!device.musicListenPending) return;
    device.musicListenPending = false;
    device.onMusicListenReady?.();
  }
  signal.addEventListener('abort', () => queueMicrotask(finish), { once: true });
  return finish;
}

const ROTATE_AFTER_MS = 45_000;
const MAX_BACKLOG_MS = 1500;
const REPLAY_MS = 960;

export function isListeningForTurn(device) {
  return Boolean(device.listening && (
    !isContinuousListen(device.mode)
    || device.dialogFocus?.getFocus?.() === FOCUS_STATES.FOREGROUND
    || device.vad?.hasSpeech?.()
    || (device.asrSession && !device.asrDeferred)
  ));
}

export function createPlaybackBargeIn({ audioCodec, audioFrontend, asrAudioCapture, vad, telemetry = {}, lastDiagnostics = {}, logger, onSpeech }) {
  function stop(device) {
    clearWatch(device);
    device.replyPlayback = false;
  }

  function start(device, musicSignal) {
    // Preserve confirmed onset windows across the first packet of this run only.
    if (musicSignal && device.playbackWatch?.gapSignal === musicSignal) device.playbackWatch.gapSignal = null;
    else clearWatch(device);
    device.replyPlayback = true;
    device.replyStartedFor = device.activeTurnAbort;
    device.playbackSuppressionReported = false;
  }

  function recordReset(reason) {
    lastDiagnostics.lastPlaybackResetAt = new Date().toISOString();
    lastDiagnostics.lastPlaybackResetReason = reason;
    logger?.info?.(`[stackchan-gateway] playback VAD reset: ${reason}`);
  }

  function arm(device, audioChunks = [], times = new WeakMap()) {
    const input = {
      audioFormat: device.audioFormat,
      audioSampleRate: device.audioSampleRate,
      audioChannels: device.audioChannels,
      audioFrameDurationMs: device.audioFrameDurationMs,
      audioChunks,
    };
    const frameMs = Math.max(10, Number(input.audioFrameDurationMs) || 60);
    const frames = (ms) => Math.ceil(ms / frameMs);
    const hp = createHighpassState();
    const detector = audioFrontend.createVadSession();
    const gapSignal = !device.replyPlayback && pendingMusic(device) ? device.musicStreamSignal : null;
    const music = Boolean(device._musicPlayToken || gapSignal);
    // Silero already needs ~250 ms before declaring speech. Keep two full
    // positive windows for music, but don't relax TTS or energy-only fallback.
    const windowFrames = frames(120);
    const minSpeechFrames = music && detector ? 2 * windowFrames : frames(360);
    const onsetFrames = frames(music ? 360 : 120);
    const watch = { times, input, frameMs, pendingFrames: audioChunks.length, gapSignal };
    let rms = null;
    watch.vad = createAutoListenVad({
      device: input,
      audioCodec,
      speechDetector: detector,
      preprocessPcm16: (pcm, opts) => audioFrontend.preprocessChunkPcm16(pcm, { ...opts, state: hp }),
      speechRmsThreshold: Math.max(350, 2 * (Number(vad?.speechRmsThreshold) || DEFAULT_SPEECH_RMS_THRESHOLD)),
      enforceMinRmsWithNeuralVad: true,
      strictSpeech: true,
      windowFrames, minSpeechFrames,
      preRollFrames: onsetFrames,
      keepListeningOnNoSpeech: true,
      detectorResetMs: ROTATE_AFTER_MS,
      onDetectorReset() {
        telemetry.playbackVadRotations = (telemetry.playbackVadRotations || 0) + 1;
        recordReset('idle_rotation');
      },
      onWindowMetrics(metrics) {
        watch.pendingFrames -= windowFrames;
        rms = metrics.rms == null ? null : Math.round(metrics.rms);
        if (metrics.isSpeech) return;
        const reason = metrics.method === 'dtx' || rms === null || metrics.method === 'neural_unavailable'
          ? metrics.method : rms < metrics.threshold ? 'below_rms' : 'not_speech';
        const counts = telemetry.playbackRejectedWindows ??= {};
        counts[reason] = (counts[reason] || 0) + 1;
      },
      logger,
      onSpeechStart: ({ firstSpeechChunk }) => {
        if (device.playbackWatch !== watch || suppressionReason(device)) return;
        if (!device.replyPlayback && !pendingMusic(device)) return;
        const first = audioChunks.indexOf(firstSpeechChunk);
        const carried = audioChunks.slice(Math.max(0, first - onsetFrames));
        lastDiagnostics.lastBargeInRms = rms;
        const levels = telemetry.bargeInRmsBuckets ??= {};
        const bucket = rms < 600 ? 'below600' : rms < 1200 ? '600to1199' : '1200plus';
        levels[bucket] = (levels[bucket] || 0) + 1;
        logger?.info?.(`[stackchan-gateway] playback speech music=${music} rms=${rms} carriedFrames=${carried.length}`);
        onSpeech(device, carried, times.get(firstSpeechChunk) ?? Date.now());
      },
      onSpeechEnd(reason) {
        if (device.playbackWatch !== watch) return;
        device.playbackWatch = null;
        recordReset(reason);
      },
    });
    device.playbackWatch = watch;
    watch.vad.start();
    return watch;
  }

  function push(device, payload) {
    if (!device.replyPlayback && !pendingMusic(device)) return false;
    // Energy and VAD cannot tell a speaker from its own TTS without an echo reference.
    const reason = suppressionReason(device);
    if (reason) {
      if (device.playbackWatch) clearWatch(device);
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
    let watch = device.playbackWatch || arm(device);
    const chunk = Buffer.from(payload);
    asrAudioCapture?.noteChunk(chunk);
    watch.times.set(chunk, Date.now());
    watch.input.audioChunks.push(chunk);
    watch.pendingFrames++;
    // Retire a stalled decode, but replay the recent tail with original receipt times.
    if (watch.pendingFrames * watch.frameMs > MAX_BACKLOG_MS) {
      clearWatch(device);
      telemetry.playbackBacklogRebuilds = (telemetry.playbackBacklogRebuilds || 0) + 1;
      recordReset('decode_backlog');
      watch = arm(device, watch.input.audioChunks.slice(-Math.ceil(REPLAY_MS / watch.frameMs)), watch.times);
    }
    watch.vad.onFrame();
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
