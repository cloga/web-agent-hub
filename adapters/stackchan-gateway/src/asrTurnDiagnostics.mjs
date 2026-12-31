import { createAsrAudioMeter } from './asrAudioMetrics.mjs';
import { updateLastDenoiseDiagnostics } from './asrTelemetry.mjs';
import { prepareUplinkPcm16, prepareUplinkWav } from './audioCodec.mjs';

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

export function createUtteranceAudioPrep({ rawChunks, device, codec, audioFrontend, capture, lastDiagnostics, logger }) {
  let built, promise, raw, output, durationMs;
  let denoise = updateLastDenoiseDiagnostics(lastDiagnostics);
  const channels = Math.max(1, Math.min(2, Math.floor(Number(device.audioChannels) || 1)));
  const ensure = () => (promise ??= prepareUplinkWav(rawChunks, device, {
    codec, logger,
    preprocessPcm16(pcm, opts) {
      const res = audioFrontend.processUtterancePcm16(pcm, opts);
      durationMs = Math.round(pcm.length * 500 / (opts.sampleRate * channels));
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
    built = result;
    if (built?.wav?.length) lastDiagnostics.lastSttBytes = built.wav.length;
    return built;
  }));
  return {
    ensure,
    get built() { return built; },
    get durationMs() { return durationMs ?? null; },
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

export function createAsrDecisionTrace({
  capture, device, turnStartedAt, vadMethod, vadReason, peakRmsDb, playbackSuppressedFrames, priorAudioMs,
  speakerProfiles, listenMode, entryListenState = '', turnTrace, doaTelemetry, speakerGaze, hardwareCtrl, telemetry, logger,
  audioDiagSampler = null, prepareDiagPcm = null,
}) {
  let reported = false;
  return ({ transcript, asrFinal, summary, sttMs, speakerMatch, savedPrefix, turnId, sessionId, decision, decisionReason = '', agent }) => {
    if (reported) return;
    reported = true;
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
      turnId, sessionId, deviceId: device.id, listenState: entryListenState || listenMode?.getState?.(device.id)?.mode || 'ambient',
      audio: { ...audio, ...(captureId ? { captureId } : {}) }, speaker,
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
      decision, decisionReason, ...(agent ? { agent } : {}),
    };
    if (doaTelemetry) doaTelemetry.recordTurnTraceAsync({ device, turnTrace, baseRecord, speakerGaze, hardwareCtrl });
    else turnTrace?.record?.(baseRecord);
  };
}
