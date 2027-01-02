import { createHighpassState } from './audioFrontend.mjs';
import { createAutoListenVad } from './vad.mjs';
import { classifyAmbientUtterance, isDirectedInterruption } from './ambientGate.mjs';
import { hasEnrolledSpeakerProfiles } from './asrTurnDiagnostics.mjs';
import { normalizeWakePrefix } from './turnTrace.mjs';
import { isPendingRecallAlias } from './pendingTurnRecovery.mjs';
import { evaluatePreemptingCommandGate, isEnteringPassiveListenMode, isPreemptingCommand, isResidualNoise, requiresFinalShortCommandEvidence } from './preemptingCommandGate.mjs';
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

export function isPlaybackDirectWake(transcript) {
  const text = normalizeWakePrefix(transcript.trim());
  return /^(?:(?:你好|嗨|嘿|喂|诶|请|麻烦)[，,\s]*)?(?:小智|栈酱|stack\s*chan|小机器人|小助手|语音助手)(?:$|[，,。！？!?\s])/iu.test(text)
    || /(?:^|[，,。！？!?\s])(?:小智|栈酱|stack\s*chan)(?:$|[，,。！？!?\s])/iu.test(text);
}

function isTtsEcho(transcript, playbackText) {
  if (!playbackText) return false;
  const normalize = (text) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  const heard = normalize(transcript);
  const chars = Array.from(heard);
  if (chars.length < 2) return false;
  const spoken = normalize(playbackText);
  if (spoken.includes(heard)) return true;
  const pairs = new Set();
  let previous = '';
  for (const char of spoken) {
    if (previous) pairs.add(previous + char);
    previous = char;
  }
  let matches = 0;
  for (let i = 1; i < chars.length; i++) {
    if (pairs.has(chars[i - 1] + chars[i])) matches++;
  }
  return matches / (chars.length - 1) >= 0.65;
}

// Never let a provisional fragment enter the ordinary ambient defer buffer.
export function classifyInterruption({ transcript, speakerMatch, sttResult, audioMetrics }, {
  partial = false, speakerProfiles, parseCommand, musicActive, ambientGate, device, playbackText,
}) {
  if (!transcript || isLikelyBackgroundNoiseTranscript(transcript)) return 'noise';
  const cmd = parseCommand(device, transcript);
  const privacyStop = (cmd.command === 'rover' && cmd.action === 'stop')
    || (cmd.command === 'vision_watch' && ['pause', 'stop'].includes(cmd.action))
    || (cmd.command === 'game_companion' && cmd.action === 'stop');
  if (privacyStop) return 'accept';
  if (speakerMatch?.shouldDrop) return 'speaker';
  if (speakerMatch?.multiSpeaker || speakerMatch?.reason === 'mixed_speakers'
      || sttResult?.speakerCount > 1 || sttResult?.multiSpeaker || sttResult?.mixedSpeakers) return 'multi_speaker';
  if (sttResult?.backgroundNoise || sttResult?.isAmbient || isResidualNoise(audioMetrics)) return 'residual_noise';
  const directWake = isPlaybackDirectWake(transcript);
  const info = speakerProfiles?.getInfo?.();
  const policy = info?.gatePolicy ?? speakerProfiles?.getGatePolicy?.();
  const enrolled = info ? info.profileCount > 0 : hasEnrolledSpeakerProfiles(speakerProfiles);
  if (enrolled && policy !== 'off') {
    // Tag mode can admit an addressed guest, not an unaddressed or provisional fragment.
    const cleanMatch = speakerMatch?.matched === true && !speakerMatch.sticky
      && (!speakerMatch.reason || speakerMatch.reason === 'matched');
    if (partial || (!cleanMatch && (!directWake || policy !== 'tag'))) return 'speaker';
  }
  if (evaluatePreemptingCommandGate(cmd, {
    transcript, audio: audioMetrics, speakerProfiles, speakerMatch, speakerCount: sttResult?.speakerCount,
  })) return 'command_gate';
  // Short commands require final acoustic evidence, not an unstable ASR prefix.
  if (partial && requiresFinalShortCommandEvidence(cmd, transcript)) return 'short_command';
  if (partial && !directWake && (cmd.command === 'media' || cmd.command === 'set_volume')) return 'short_command';
  if (isPreemptingCommand(cmd) || directWake) return 'accept';
  if (isTtsEcho(transcript, device.activePlaybackText)
      || (playbackText !== device.activePlaybackText && isTtsEcho(transcript, playbackText))) return 'tts_echo';
  if (isPendingRecallAlias(transcript, cmd, musicActive())) {
    return partial && /^(?:继续|接着)说/u.test(transcript) ? 'short_command' : 'accept';
  }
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
    const announcement = detail?.kind === 'tts' && !device.dialogPlayback;
    const playbackEpoch = Number(device.audioEpoch);
    if (device.bargeInProbe || !handlers || (!owner && !announcement)) return false;
    if (detail && (!device.replyPlayback || (owner && device.replyStartedFor !== owner))) return false;
    if (announcement && (device._musicPlayToken || !Number.isFinite(playbackEpoch))) return false;
    const input = { audioChunks: chunks, audioFormat: device.audioFormat, audioSampleRate: device.audioSampleRate,
      audioChannels: device.audioChannels, audioFrameDurationMs: device.audioFrameDurationMs };
    const turnStartedAt = Date.now();
    const abortController = new AbortController();
    const grant = asrAudioCapture?.beginForChunks(chunks);
    let bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    let session, detector, timeout, finishing = false, interrupted = false, partial = '', partialAt = 0;
    // ASR can finish after the sentence changes or playback ends naturally.
    const context = { device, speakerProfiles, ambientGate, playbackText: device.activePlaybackText, ...handlers };
    const samePlayback = () => !device.dialogPlayback && !device._musicPlayToken && Number(device.audioEpoch) === playbackEpoch;
    const playing = () => device.replyPlayback && (announcement ? samePlayback() : device.dialogPlayback && device.replyStartedFor === owner);
    const waiting = () => !detail && device.activeTurnAbort === owner && !device.replyPlayback;

    function owns() {
      if (device.bargeInProbe !== probe) return false;
      if (device.conn.readyState !== 'open' || (device.activeTurnAbort && device.activeTurnAbort !== owner)
          || (announcement && !interrupted && !samePlayback())) {
        cancel();
        return false;
      }
      return true;
    }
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
        if (interrupted && isPlaybackDirectWake(partial) && !isEnteringPassiveListenMode(context.parseCommand(device, partial))) {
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
        if (!owns() || !result.transcript?.trim()) return false;
        if (interrupted || (!detail && !playing() && !waiting())) return true;
        rejection = classifyInterruption(result, context);
        return rejection === 'accept';
      };
      const result = await handlers.recognize({ device, rawChunks: chunks, asrSession: session, capture, abortController,
        turnStartedAt, priorAudioMs: chunks.length * input.audioFrameDurationMs, vadMethod: device.lastVadMethod, accept });
      clearTimeout(timeout);
      if (!owns()) return;
      if (result.failed || result.aborted || !result.transcript?.trim()) {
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
      cancel, end, fromPlayback: Boolean(detail),
      push(payload) {
        if (!owns() || finishing) return;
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
