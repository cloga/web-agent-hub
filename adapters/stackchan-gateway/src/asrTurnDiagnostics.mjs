import { createAsrAudioMeter } from './asrAudioMetrics.mjs';
import { getBargeInCapture } from './playbackBargeIn.mjs';
export { markBargeInCapture } from './playbackBargeIn.mjs';
import { updateLastDenoiseDiagnostics } from './asrTelemetry.mjs';
import { prepareUplinkPcm16, prepareUplinkWav } from './audioCodec.mjs';
import { highpassOnlyPcm16 } from './audioFrontend.mjs';
import { formatTurnError, wrapPcm16AsWav } from './speechErrors.mjs';
import { speakErrorWithNetworkFallback } from './networkAlert.mjs';
import {
  MAX_DIARIZATION_SEGMENTS, MAX_TURN_VOICEPRINT_AUDIO_MS, MAX_VOICEPRINT_AUDIO_MS, SHORT_VOICEPRINT_TURN_MS,
} from './voiceprintDiarization.mjs';

export async function prepareCaptureReplay(chunks, device, { codec, audioFrontend, logger }) {
  let audio;
  const channels = Math.max(1, Math.min(2, Math.floor(Number(device.audioChannels) || 1)));
  await prepareUplinkPcm16(chunks, device, {
    codec, logger,
    preprocessPcm16(raw, opts) {
      const denoised = audioFrontend.processUtterancePcm16(raw, opts).pcm;
      audio = { raw, denoised, rate: opts.sampleRate, channels };
      return denoised;
    },
  });
  return audio;
}

export function createUtteranceAudioPrep({ rawChunks, device, codec, audioFrontend, capture, lastDiagnostics, logger, highpassOnly = false }) {
  let built, promise, raw, output, durationMs, getHighpassWav;
  let denoise = updateLastDenoiseDiagnostics(lastDiagnostics);
  const channels = Math.max(1, Math.min(2, Math.floor(Number(device.audioChannels) || 1)));
  const ensure = () => (promise ??= prepareUplinkWav(rawChunks, device, {
    codec, logger,
    preprocessPcm16(pcm, opts) {
      if (highpassOnly && pcm.length % (channels * 2)) return pcm;
      const highpass = () => highpassOnlyPcm16(audioFrontend, pcm, opts);
      const started = performance.now();
      const res = highpassOnly
        ? { pcm: highpass(), backend: audioFrontend?.highpassHz === 0 ? 'passthrough' : 'highpass', latencyMs: performance.now() - started }
        : audioFrontend.processUtterancePcm16(pcm, opts);
      if (res.denoised) getHighpassWav = () => wrapPcm16AsWav(highpass(), { ...opts, channels });
      durationMs = pcm.length * 500 / (opts.sampleRate * channels);
      const meter = createAsrAudioMeter();
      meter.addRaw(pcm);
      meter.addDenoised(res.pcm);
      if (capture) { raw = pcm; output = res.pcm; }
      denoise = {
        ...meter.metrics(), denoiseMs: res.latencyMs, denoiseBackend: res.backend,
        denoiseApplied: Boolean(res.denoised), denoiseChunks: res.denoised ? 1 : 0,
        denoiseMode: 'utterance', denoiseDegraded: res.denoiseDegraded,
      };
      return res.pcm;
    },
  }).then((result) => {
    // Encoded passthrough (including a failed Opus decode) is not retryable PCM.
    if (highpassOnly && durationMs == null) return null;
    built = result;
    if (built?.wav?.length) lastDiagnostics.lastSttBytes = built.wav.length;
    return built;
  }));
  return {
    ensure,
    async ensureEnrollment() {
      const audio = await ensure();
      // A neural model may crop the last hop; the store must see the full duration.
      if (getHighpassWav && durationMs > MAX_VOICEPRINT_AUDIO_MS) return { wav: getHighpassWav() };
      return { wav: audio?.wav, getHighpassWav };
    },
    getHighpassWav: () => getHighpassWav?.() || null,
    get built() { return built; },
    get durationMs() { return durationMs == null ? null : Math.round(durationMs); },
    get exceedsTurnLimit() { return durationMs > MAX_TURN_VOICEPRINT_AUDIO_MS; },
    get denoise() { return denoise; },
    recordCapture() {
      if (!capture) return;
      capture.resetAudio(); // Capture the REST pair, not the failed streaming attempt or voiceprint-only input.
      if (built && raw && output) {
        capture.append('raw', raw, built.sampleRate, channels);
        capture.append('denoised', output, built.sampleRate, channels);
      }
    },
  };
}

export async function prepareTurnVoiceprint({ streaming, rawChunks, rawChunkBytes, device, prep, codec, audioFrontend, speakerProfiles, signal, logger }) {
  const rate = Math.max(8000, Math.min(48000, Math.floor(Number(device.audioSampleRate) || 16000)));
  const channels = Math.max(1, Math.min(2, Math.floor(Number(device.audioChannels) || 1)));
  const maxBytes = rate * channels * 2 * MAX_TURN_VOICEPRINT_AUDIO_MS / 1000;
  const maxPackets = Math.max(1, Math.ceil(MAX_TURN_VOICEPRINT_AUDIO_MS / Math.max(10, Number(device.audioFrameDurationMs) || 60)));
  const denoiseLimitBytes = rate * channels * 2 * MAX_VOICEPRINT_AUDIO_MS / 1000;
  const denoiseLimitPackets = Math.max(1, Math.ceil(MAX_VOICEPRINT_AUDIO_MS / Math.max(10, Number(device.audioFrameDurationMs) || 60)));
  const opus = device.audioFormat === 'opus';
  const capped = streaming && (opus ? rawChunks.length > maxPackets : rawChunkBytes > maxBytes);
  const longStreaming = streaming && (opus ? rawChunks.length > denoiseLimitPackets : rawChunkBytes > denoiseLimitBytes);
  const onError = (err) => {
    logger?.warn?.(`[stackchan-gateway] voiceprint analysis failed: ${err?.message || err}`);
    return null;
  };
  let audio;
  let truncated = capped;
  let usedNeuralDenoise = false;
  try {
    if (capped || longStreaming) {
      const sourceChunks = capped
        ? (opus ? rawChunks.slice(0, maxPackets) : takeAudioPrefix(rawChunks, maxBytes))
        : rawChunks;
      audio = await prepareUplinkWav(sourceChunks, device, {
        codec, logger,
        preprocessPcm16: (pcm, opts) => {
          if (pcm.length > maxBytes) truncated = true;
          return highpassOnlyPcm16(audioFrontend, pcm.subarray(0, maxBytes), opts);
        },
      });
    } else {
      audio = prep.built || await prep.ensure();
      usedNeuralDenoise = Boolean(prep.denoise?.denoiseApplied);
      if (prep.exceedsTurnLimit === true) truncated = true;
    }
  } catch (err) { return onError(err); }
  if (!audio?.wav?.length || signal.aborted) return null;

  const identify = async (result) => {
    if (signal.aborted) return null;
    try {
      const opts = {
        sampleRate: rate, stickyKey: device.id || '', truncated,
        utterances: result?.utterances?.length ? result.utterances : result?.segments,
      };
      let match = await speakerProfiles.identify(audio.wav, opts);
      if (match?.reason === 'low_rms' && usedNeuralDenoise && !signal.aborted) {
        const hpWav = prep.getHighpassWav?.();
        if (hpWav?.length) {
          logger?.info?.('[stackchan-gateway] voiceprint_retry reason=low_rms input=highpass');
          match = await speakerProfiles.identify(hpWav, opts);
        }
      }
      return match;
    } catch (err) { return onError(err); }
  };
  if (audio.pcmBytes * 1000 < SHORT_VOICEPRINT_TURN_MS * rate * channels * 2) {
    const pending = identify();
    return () => pending;
  }
  return identify;
}

function takeAudioPrefix(chunks, bytes) {
  const prefix = [];
  for (const chunk of chunks) {
    if (!chunk?.length || bytes <= 0) continue;
    prefix.push(chunk.subarray(0, bytes));
    bytes -= chunk.length;
    if (bytes <= 0) break;
  }
  return prefix;
}

export function buildVoiceprintAttestation(match, { hasEarlierAudio = false, speakerCount = 0 } = {}) {
  if (!match?.evidence) return null;
  const e = match.evidence;
  return {
    profileId: e.profileId, profileName: match.speakerName, boundMemberId: e.boundMemberId,
    autoReadonlyEnabled: e.autoReadonlyEnabled, matched: match.matched,
    multiSpeaker: match.multiSpeaker !== false || speakerCount > 1, stickyUsed: match.sticky === true,
    complete: e.complete, hasEarlierAudio, reason: match.reason, score: e.score,
    effectiveMinScore: e.effectiveMinScore, secondBestScore: e.secondBestScore, margin: e.margin,
    minMargin: e.minMargin, segmentCount: match.segments.length, verifiedAt: e.verifiedAt,
  };
}

export function recordSpeakerDiagnostics(lastDiagnostics, match, profiles) {
  if (!match || match.reason === 'gate_off' || match.reason === 'no_profiles') return;
  const info = profiles.getInfo?.();
  const round = (score) => Number.isFinite(score) ? Math.round(score * 1000) / 1000 : null;
  const entry = {
    at: new Date().toISOString(), name: match.matched && !match.multiSpeaker ? (match.speakerName || '') : '',
    matched: match.matched === true, shouldDrop: match.shouldDrop === true, multiSpeaker: match.multiSpeaker === true,
    score: round(match.score), minScore: round(match.minScore ?? info?.minScore), effectiveMinScore: round(match.effectiveMinScore),
    gatePolicy: match.gatePolicy || info?.gatePolicy || profiles.getGatePolicy?.() || '', reason: match.reason || '',
    speakers: (match.speakers || []).slice(0, MAX_DIARIZATION_SEGMENTS)
      .map(({ name, score, durationMs, segmentsCount, startMs, endMs }) => ({ name, score, durationMs, segmentsCount, startMs, endMs })),
    segments: (match.segments || []).slice(0, MAX_DIARIZATION_SEGMENTS)
      .map(({ startMs, endMs, durationMs, matched, speakerName, score, reason }) => ({ startMs, endMs, durationMs, matched, speakerName, score, reason })),
  };
  lastDiagnostics.lastSpeaker = entry;
  lastDiagnostics.recentSpeakers = [entry, ...(lastDiagnostics.recentSpeakers || [])].slice(0, 8);
}

export function hasEnrolledSpeakerProfiles(speakerProfiles) {
  if (!speakerProfiles || typeof speakerProfiles.identify !== 'function') return false;
  if (typeof speakerProfiles.getInfo === 'function') {
    const info = speakerProfiles.getInfo();
    if (info?.gatePolicy === 'off') return false;
    return Number(info?.profileCount || 0) > 0;
  }
  if (typeof speakerProfiles.getGatePolicy === 'function' && speakerProfiles.getGatePolicy() === 'off') return false;
  if (typeof speakerProfiles.listProfiles === 'function') {
    const list = speakerProfiles.listProfiles();
    return Array.isArray(list) && list.length > 0;
  }
  return true;
}

export async function reportTurnError({ err, device, sessionId, hostId, sessionRouter, stage, lastDiagnostics, logger, networkAlert, speakToDevice }) {
  const turnErr = formatTurnError(err, {
    sessionId: sessionId || sessionRouter.getActiveSession()?.sessionId || '',
    hostId: hostId || sessionRouter.getComputeBinding?.()?.hostId || '',
  });
  lastDiagnostics.lastTurnError = turnErr;
  lastDiagnostics.lastError = turnErr.summary;
  logger.warn?.(`[stackchan-gateway] turn error (${turnErr.summary}) [session=${turnErr.sessionId || '-'} host=${turnErr.hostId || '-'}]: ${err?.message || err}`);
  stage.updateSubtitle({ author: '对话异常', text: turnErr.userMessage, emotion: 'sad', session: sessionRouter.getActiveSession() });
  await speakErrorWithNetworkFallback({ networkAlert, speakToDevice, device, message: turnErr.userMessage, err });
}

export function recordAgentTurnTelemetry(telemetry, recordGatewayE2eTurn, e2eTelemetry, data) {
  telemetry.turns += 1;
  if (typeof recordGatewayE2eTurn === 'function') {
    telemetry.lastTurn = recordGatewayE2eTurn(e2eTelemetry, data).lastTurn;
    return;
  }
  const { sttResult, speechProvider, sttMs, turnStartedAt, wavLen, completed, asrTurnSummary } = data;
  const usedAsr = String(sttResult?.provider || speechProvider?.getLastAsrProvider?.() || '').trim();
  const usedTts = String(speechProvider?.getLastTtsProvider?.() || '').trim();
  telemetry.lastTurn = {
    sttMs, ttfaMs: null, totalMs: Date.now() - turnStartedAt, sttBytes: wavLen, ok: Boolean(completed),
    updatedAt: new Date().toISOString(),
    ...(usedAsr ? { asrProvider: usedAsr } : {}),
    ...(usedTts ? { ttsProvider: usedTts } : {}),
    ...(asrTurnSummary || {}),
  };
}

export function createAsrDecisionTrace({
  capture, rawChunks, device, turnStartedAt, vadMethod, vadReason, peakRmsDb, playbackSuppressedFrames, priorAudioMs,
  speakerProfiles, listenMode, entryListenState = '', turnTrace, doaTelemetry, speakerGaze, hardwareCtrl, telemetry, logger,
  audioDiagSampler = null, audioCodec, audioFrontend,
}) {
  const deviceMode = device.mode, voiceBargeIn = device.voiceBargeIn === true;
  const bargeIn = getBargeInCapture(rawChunks);
  const diagChunks = rawChunks.length && audioDiagSampler?.enabled ? rawChunks.slice() : null;
  const prepareDiagPcm = diagChunks ? async () => {
    let prePcm = null, postPcm = null;
    await prepareUplinkWav(diagChunks, device, {
      codec: audioCodec, logger,
      preprocessPcm16: (pcm, opts) => { prePcm = Buffer.from(pcm); const res = audioFrontend.processUtterancePcm16(pcm, opts); postPcm = Buffer.from(res.pcm); return res.pcm; },
    });
    return { prePcm, postPcm };
  } : null;
  let reported = false;
  return ({ transcript, asrFinal, summary, sttMs, speakerMatch, savedPrefix, turnId, sessionId, decision, decisionReason = '', agent, abortReason, pendingRecovery }) => {
    if (reported) return;
    reported = true;
    if (['device_disconnected', 'device_abort', 'listen_start', 'listen_text', 'voice_barge_in', 'thinking_barge_in', 'continuation_merge'].includes(abortReason?.code)) {
      decision = abortReason.code === 'continuation_merge' ? 'continuation_merged' : 'aborted';
      decisionReason = abortReason.code;
      agent ??= { dispatched: Boolean(turnId) };
    }
    if (bargeIn) {
      const outcomes = telemetry.bargeInOutcomes ??= {};
      const counts = outcomes[bargeIn.kind] ??= {};
      counts[decision] = (counts[decision] || 0) + 1;
      if (decision === 'empty_asr' || decision === 'noise_filtered') counts.suspectedFalse = (counts.suspectedFalse || 0) + 1;
    }
    const durationMs = summary?.audioDurationMs ?? (priorAudioMs || null);
    const textChars = asrFinal.length;
    const suspectedTruncation = (durationMs >= 2500 && textChars > 0 && textChars < 6)
      || (decision === 'empty_asr' && durationMs >= 2000);
    if (suspectedTruncation) {
      telemetry.suspectedTruncations = (telemetry.suspectedTruncations || 0) + 1;
      logger?.warn?.(`[stackchan-gateway] suspected_truncation audio_ms=${durationMs} text_chars=${textChars}`);
    }
    const diagAudio = audioDiagSampler?.enqueueCapture?.({
      decision, reason: decisionReason, durationMs: durationMs || 0, transcript,
      preparePcm: prepareDiagPcm,
      sampleRate: device?.audioSampleRate || 16000, channels: device?.audioChannels || 1,
      meta: { deviceId: device.id, vadMethod, asrProvider: summary?.asrProvider || '', lastPartial: summary?.lastPartial || '' },
    }) || null;
    const audio = {
      durationMs, vadMethod, vadReason, peakRmsDb,
      rawRmsDb: summary?.rawRmsDb ?? null, denoisedRmsDb: summary?.denoisedRmsDb ?? null,
      denoiseAttenuationDb: summary?.denoiseAttenuationDb ?? null, asrDurationMs: summary?.asrDurationMs ?? sttMs,
      suspectedTruncation, playbackSuppressedFrames,
      ...(summary?.preDenoiseRmsDb !== undefined ? { preDenoiseRmsDb: summary.preDenoiseRmsDb } : (summary?.rawRmsDb !== undefined ? { preDenoiseRmsDb: summary.rawRmsDb } : {})),
      ...(summary?.postDenoiseRmsDb !== undefined ? { postDenoiseRmsDb: summary.postDenoiseRmsDb } : (summary?.denoisedRmsDb !== undefined ? { postDenoiseRmsDb: summary.denoisedRmsDb } : {})),
      ...(summary?.denoiseMs !== undefined ? { denoiseMs: summary.denoiseMs } : {}),
      ...(summary?.denoiseApplied !== undefined ? { denoiseApplied: summary.denoiseApplied } : {}),
      ...(summary?.denoiseBackend ? { denoiseBackend: summary.denoiseBackend } : {}),
      ...(summary?.denoiseMode ? { denoiseMode: summary.denoiseMode } : {}),
      ...(summary?.denoiseDegraded ? { denoiseDegraded: summary.denoiseDegraded } : {}),
      ...(diagAudio ? { diagAudio } : {}),
    };
    const speaker = {
      name: speakerMatch?.speakerName || '', score: speakerMatch?.score ?? null, minScore: speakerMatch?.minScore ?? null,
      secondBestScore: speakerMatch?.secondBestScore, margin: speakerMatch?.margin,
      gatePolicy: speakerMatch?.gatePolicy || speakerProfiles?.getGatePolicy?.() || '', reason: speakerMatch?.reason || '',
    };
    const asrReason = summary?.reason || (decision === 'empty_asr' ? 'empty_transcript' : '');
    const captureId = capture?.finish({
      ts: new Date(turnStartedAt).toISOString(), deviceId: device.id, turnId, ...audio, speaker, asrFinal, asrReason,
      denoiseBackend: summary?.denoiseBackend || '', denoiseMode: summary?.denoiseMode || '',
      denoiseApplied: summary?.denoiseApplied ?? false, denoiseDegraded: summary?.denoiseDegraded || '',
      asrProvider: summary?.asrProvider || '', asrModel: summary?.asrModel || '',
      asrUsedStreaming: summary?.asrUsedStreaming ?? false, decision, decisionReason,
    });
    const baseRecord = {
      deviceMode, voiceBargeIn, ...(abortReason?.disconnectCode != null ? { disconnectCode: abortReason.disconnectCode } : {}),
      turnId, sessionId, deviceId: device.id, listenState: entryListenState || listenMode?.getState?.(device.id)?.mode || 'ambient',
      audio: { ...audio, ...(bargeIn ? { bargeIn } : {}), ...(captureId ? { captureId } : {}) }, speaker,
      asr: {
        transcript, mergedPrefix: savedPrefix, reason: asrReason,
        ...(summary?.asrProvider ? { provider: summary.asrProvider } : {}),
        ...(summary?.asrModel ? { model: summary.asrModel } : {}),
        ...(summary?.sttMs !== undefined ? { sttMs: summary.sttMs } : (sttMs > 0 ? { sttMs } : {})),
        ...(summary?.asrUsedStreaming !== undefined ? { usedStreaming: summary.asrUsedStreaming } : {}),
        ...(summary?.asrFallback !== undefined ? { fallbackUsed: summary.asrFallback } : {}),
        ...(summary?.partialsCount !== undefined ? { partialsCount: summary.partialsCount } : {}),
        ...(summary?.lastPartial ? { lastPartial: summary.lastPartial } : {}),
      },
      decision, decisionReason, ...(agent ? { agent } : {}), ...(pendingRecovery ? { pendingRecovery } : {}),
    };
    if (doaTelemetry) doaTelemetry.recordTurnTraceAsync({ device, turnTrace, baseRecord, speakerGaze, hardwareCtrl });
    else turnTrace?.record?.(baseRecord);
  };
}
