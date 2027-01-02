import { createHighpassState } from './audioFrontend.mjs';
import { createAutoListenVad } from './vad.mjs';
import { classifyAmbientUtterance, isDirectedInterruption } from './ambientGate.mjs';
import { hasEnrolledSpeakerProfiles } from './asrTurnDiagnostics.mjs';
import { isExplicitWakeOrDirectCall } from './turnTrace.mjs';
import { isPendingRecallAlias } from './pendingTurnRecovery.mjs';
import { evaluatePreemptingCommandGate, isEnteringPassiveListenMode, isPreemptingCommand, requiresFinalShortCommandEvidence } from './preemptingCommandGate.mjs';
import { isLikelyBackgroundNoiseTranscript } from './speedPresets.mjs';
import { markBargeInCapture } from './playbackBargeIn.mjs';
import { parseLayer1VoiceCommand } from './voiceCommands.mjs';
import { parseSpeechVoiceCommand } from './speech.mjs';
import { parseStageVoiceControl } from './stageHub.mjs';
import { getPendingFoodChoice } from './miniGames.mjs';
import { getPendingPlaceChoice } from './placeScenery.mjs';
import { getPendingBirthdayBlow } from './birthdayMode.mjs';

export function createTurnCommandParser({ musicActive, sessionRouter, homework, werewolf, gameCompanion, roverControl }) {
  return (device, transcript, pendingRebootActive = device.pendingReboot?.expiresAt > Date.now()) =>
    parseLayer1VoiceCommand(transcript, {
      musicActive: musicActive(), sessionRouter, parseSpeechVoiceCommand, parseStageVoiceControl, roverControl, deviceId: device.id,
      homeworkActive: Boolean(homework?.isActive?.()), werewolfActive: Boolean(werewolf?.isActive?.()),
      pendingPowerOffActive: Boolean(device.pendingPowerOff && Number(device.pendingPowerOff.expiresAt || 0) > Date.now()),
      gameCompanionActive: gameCompanion?.isActive(device), pendingRebootActive, pendingFoodChoice: getPendingFoodChoice(device),
      pendingPlaceChoice: getPendingPlaceChoice(device), pendingBirthdayBlow: getPendingBirthdayBlow(device),
    });
}

// Never let a provisional fragment enter the ordinary ambient defer buffer.
export function classifyInterruption({ transcript, speakerMatch, sttResult, audioMetrics }, {
  partial = false, speakerProfiles, parseCommand, musicActive, ambientGate, device,
}) {
  if (!transcript || isLikelyBackgroundNoiseTranscript(transcript)) return 'noise';
  const cmd = parseCommand(device, transcript);
  const privacyStop = (cmd.command === 'rover' && cmd.action === 'stop')
    || (cmd.command === 'vision_watch' && ['pause', 'stop'].includes(cmd.action))
    || (cmd.command === 'game_companion' && cmd.action === 'stop');
  if (!privacyStop && (speakerMatch?.shouldDrop || (!speakerMatch && hasEnrolledSpeakerProfiles(speakerProfiles)
      && (partial || speakerProfiles.getGatePolicy?.() === 'enrolled_only')))) return 'speaker';
  if (evaluatePreemptingCommandGate(cmd, {
    transcript, audio: audioMetrics, speakerProfiles, speakerMatch, speakerCount: sttResult?.speakerCount,
  })) return 'command_gate';
  // Short commands require final acoustic evidence, not an unstable ASR prefix.
  if (partial && requiresFinalShortCommandEvidence(cmd, transcript)) return 'short_command';
  if (isPreemptingCommand(cmd) || isPendingRecallAlias(transcript, cmd, musicActive())) return 'accept';
  if (isExplicitWakeOrDirectCall(transcript)) return 'accept';
  if (partial || !isDirectedInterruption(transcript)) return 'ambient';
  const context = { deviceId: device.id, transcript, listenState: 'ambient',
    rawRmsDb: audioMetrics?.rawRmsDb, speakerMatched: speakerMatch?.matched, speakerScore: speakerMatch?.score };
  const result = ambientGate?.preview?.(context) ?? ambientGate?.evaluate?.(context) ?? classifyAmbientUtterance(transcript, context);
  return result.action === 'PASS' ? 'accept' : 'ambient';
}

export function createBargeInGate({
  audioCodec, audioFrontend, asrAudioCapture, streamingAsr, vad, maxAudioBytesPerUtterance,
  speakerProfiles, ambientGate, turnTrace, listenMode, uplink, onBargeInAbort, onVadSpeechEnd, logger,
}) {
  let handlers;
  function start(device, chunks, { onsetAt, detail, rearm } = {}) {
    const owner = device.activeTurnAbort;
    if (!owner || device.bargeInProbe || !handlers) return false;
    const input = { audioChunks: chunks, audioFormat: device.audioFormat, audioSampleRate: device.audioSampleRate,
      audioChannels: device.audioChannels, audioFrameDurationMs: device.audioFrameDurationMs };
    const turnStartedAt = Date.now();
    const abortController = new AbortController();
    const grant = asrAudioCapture?.beginForChunks(chunks);
    let bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    let session, detector, timeout, finishing = false, interrupted = false, partial = '', partialAt = 0;
    const context = { device, speakerProfiles, ambientGate, ...handlers };
    const owns = () => device.bargeInProbe === probe && device.conn.readyState === 'open'
      && (!device.activeTurnAbort || device.activeTurnAbort === owner);
    const playing = () => device.replyPlayback && device.dialogPlayback && device.replyStartedFor === owner;
    const waiting = () => !detail && device.activeTurnAbort === owner && !device.replyPlayback;

    function cancel() {
      if (device.bargeInProbe !== probe) return;
      device.bargeInProbe = null;
      clearTimeout(timeout);
      detector?.stop();
      abortController.abort();
      session?.abort?.();
    }
    function ignore(reason) {
      cancel();
      turnTrace?.record?.({ decision: 'barge_in_ignored', decisionReason: reason });
      if (interrupted) device.listening = false;
      if (waiting()) rearm?.();
      else if (!device.replyPlayback && !device.activeTurnAbort) uplink.resumeAutoListening(device);
    }
    function preempt() {
      if (interrupted || (!playing() && !waiting())) return;
      interrupted = true;
      device.bargeInProbe = null;
      onBargeInAbort(device, { setIdle: false, reason: playing() ? 'voice_barge_in' : 'thinking_barge_in', onsetAt });
      device.bargeInProbe = probe;
      device.listening = true;
    }
    function onPartial(text) {
      if (!owns() || interrupted) return;
      partial = String(text || '').trim();
      partialAt = Date.now();
      grant?.partial(partial);
      if (classifyInterruption({ transcript: partial }, { ...context, partial: true }) === 'accept') {
        preempt();
        if (interrupted && isExplicitWakeOrDirectCall(partial) && !isEnteringPassiveListenMode(context.parseCommand(device, partial))) {
          listenMode.enterActive(device.id, 'wake_word');
        }
      }
    }
    async function finish(reason = 'silence', meta) {
      if (!owns() || finishing) return;
      finishing = true;
      detector.stop();
      timeout = setTimeout(() => {
        if (owns()) ignore('asr_timeout');
      }, 10_000);
      timeout.unref?.();
      const capture = uplink.getTurnCapture({ ...input, asrDebugTurn: grant }, chunks, Boolean(session));
      let rejection = 'empty_asr';
      const accept = (result) => {
        if (!owns()) return false;
        if (interrupted || (!playing() && !waiting())) return true;
        rejection = classifyInterruption(result, context);
        return rejection === 'accept';
      };
      const result = await handlers.recognize({ device, rawChunks: chunks, asrSession: session, capture, abortController,
        turnStartedAt, priorAudioMs: chunks.length * input.audioFrameDurationMs, vadMethod: device.lastVadMethod, accept });
      clearTimeout(timeout);
      if (!owns()) return;
      if (!interrupted && (result.failed || result.aborted || !result.transcript)) {
        ignore(result.failed ? 'asr_error' : rejection);
        return;
      }
      preempt();
      device.bargeInProbe = null;
      device.listening = true;
      device.audioChunks = chunks;
      device.audioBytes = bytes;
      if (detail && interrupted) markBargeInCapture(chunks, detail);
      onVadSpeechEnd(device, reason, meta, { result, capture });
    }
    function end(reason, meta) {
      void finish(reason, meta).catch(() => {
        logger?.warn?.('[barge-in] speculative capture failed');
        if (owns()) ignore('asr_error');
      });
    }
    const probe = {
      cancel, end,
      push(payload) {
        if (finishing) return;
        if (bytes + payload.length > maxAudioBytesPerUtterance) { end('max_audio'); return; }
        const chunk = Buffer.from(payload);
        asrAudioCapture?.noteChunk(chunk);
        chunks.push(chunk);
        bytes += chunk.length;
        session?.pushChunk(chunk);
        detector.onFrame();
      },
    };
    device.bargeInProbe = probe;
    const hp = createHighpassState();
    detector = createAutoListenVad({
      ...vad, device: input, audioCodec, speechDetector: audioFrontend.createVadSession(),
      preprocessPcm16: (pcm, opts) => audioFrontend.preprocessChunkPcm16(pcm, { ...opts, state: hp }),
      initialSpeechDetected: true, initialCheckedIndex: chunks.length,
      initialSpeechDurationMs: chunks.length * input.audioFrameDurationMs,
      getPartialTranscript: () => partial, getPartialUpdatedAt: () => partialAt,
      inactivityTimeoutMs: Math.min(vad?.inactivityTimeoutMs ?? 500, 500),
      onSpeechEnd: end, logger,
    });
    detector.start();
    if (streamingAsr.isAvailable()) {
      try {
        session = streamingAsr.startSession(device, { onPartial, capture: grant });
        for (const chunk of chunks) session?.pushChunk(chunk);
      } catch {
        session?.abort?.();
        session = null;
        logger?.warn?.('[barge-in] streaming ASR unavailable; using utterance recognition');
      }
    }
    return true;
  }
  return { configure(bindings) { handlers = bindings; }, start };
}
