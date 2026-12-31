import { STACKCHAN_MSG, encodeStackChanFrame, buildSttMessage, buildEmotionMessage } from './protocol.mjs';
import { parseSpeechVoiceCommand } from './speech.mjs';
import { classifySpeechError, formatTurnError, syncDiagnosticsLastError, toStreamError, isEmptyStreamSilence, isNonRetriableAsrError } from './speechErrors.mjs';
import { speakErrorWithNetworkFallback } from './networkAlert.mjs';
import { parseStageVoiceControl } from './stageHub.mjs';
import { prepareUplinkWav } from './audioCodec.mjs';
import { isContinuousListen } from './playbackBargeIn.mjs';
import { recordGatewayAsrTurn, updateLastDenoiseDiagnostics } from './asrTelemetry.mjs';
import { computePcm16RmsDb, buildEnrichedTurnTraceFields } from './audioDiagSampler.mjs';
import { buildGatewayCapabilityHint, buildVoiceTurnPrompt, runStreamingTurnReply } from './streamingSpeaker.mjs';
import { resolveTurnExecutionOptions, isLikelyBackgroundNoiseTranscript } from './speedPresets.mjs';
import { rmsToDbfs, formatSilentStatusSummary } from './turnTrace.mjs';
import { createThinkingProgressTracker } from './thinkingProgress.mjs';
import { joinContinuationTranscript } from './vad.mjs';
import { startInactivityProbe } from './wsLiveness.mjs';
import { isActionableRebootVoiceCommand, resolveRebootConfirmation } from './deviceReboot.mjs';
import {
  parseLayer1VoiceCommand,
  executeLayer1VoiceCommand,
  dispatchTurnWithPhaseFollow,
  maybeAutoRolloverAfterTurn,
} from './voiceCommands.mjs';

const FULL_VOICE_PROMPT_EVERY_N_TURNS = 20;
const MAX_TRACKED_PROMPT_SESSIONS = 64;

function hasEnrolledSpeakerProfiles(speakerProfiles) {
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

export function createGatewayAsrTurnHandler({
  captureCameraOnListen, maxKeyframesPerTurn, voicePromptHint, deepModel = '',
  inactivityProbeTimeoutMs, inactivityProbeAttempts, sleepDelayMs = 150, timezone = '',
  downlinkPacing, downlinkPrebufferFrames, supportsStackChanFrames,
  stopDeviceVad, abortDeviceAsr, createDeferredAsrSession = null,
  acquireDialogFocus = null, releaseDialogFocus, resumeAutoListening,
  startContinuationWatch = null, stopContinuationWatch = null, resetContinuationState = null,
  computePreSttMergePlan = null, resumeContinuationListening = null, schedulePostTurn,
  getDevicePipelineMode, getSpeechProvider, getAsrProvider, getSpeechVoice, setSpeechProvider,
  getSpeedPreset, setSpeedPreset, getVolume, setVolume,
  speechProvider, audioCodec, audioFrontend, asrTelemetry, audioDiagSampler = null, e2eTelemetry = null, recordGatewayE2eTurn = null,
  thinkingCue = null, networkAlert = null, backgroundTurnWatcher = null, speakerProfiles, speakerGaze,
  listenMode = null, ambientGate = null, turnTrace = null, doaTelemetry = null, hardwareCtrl, requestDeviceReboot, stage, sessionRouter, hubClient, visionWatch,
  werewolf, unbindWerewolf, homework = null, musicPlayer = null, neteaseMusic = null, homeAssistant = null, clearWerewolfUi, clearStaleWerewolfUi,
  audioFocus, visionBuffer, resolveTargetSession, speakToDevice, stopVoiceTurn,
  recordFiltered = null, lastDiagnostics, telemetry, logger,
}) {
  const sessionPromptTurns = new Map();
  const recordSessionPromptTurn = (sessionId) => {
    if (!sessionId) return;
    const prev = sessionPromptTurns.get(sessionId) || 0;
    if (sessionPromptTurns.has(sessionId)) sessionPromptTurns.delete(sessionId);
    sessionPromptTurns.set(sessionId, prev + 1);
    if (sessionPromptTurns.size > MAX_TRACKED_PROMPT_SESSIONS) {
      const oldest = sessionPromptTurns.keys().next().value;
      if (oldest !== undefined) sessionPromptTurns.delete(oldest);
    }
  };

  async function runUtteranceStt({ device, rawChunks, asrSession, abortController, turnStartedAt, livenessProbePromise = null }) {
    let lastAttemptedAsr = String(asrSession?.backend || getAsrProvider() || '').trim().toLowerCase().replace(/-ws$/, '');
    let lastStreamRes = null;
    let wavLen = 0;
    let denoise = updateLastDenoiseDiagnostics(lastDiagnostics);
    const recordedFailureProviders = new Set();
    const recordAsrFailureOnce = (provider, err) => {
      const p = String(provider || '').trim().toLowerCase().replace(/-ws$/, '');
      if (!p || recordedFailureProviders.has(p)) return;
      recordedFailureProviders.add(p);
      speechProvider?.recordAsrFailure?.(p, err);
    };
    try {
      const rawChunkBytes = Array.isArray(rawChunks)
        ? rawChunks.reduce((sum, chunk) => sum + (chunk?.length || 0), 0)
        : 0;
      if (rawChunkBytes === 0) {
        asrSession?.abort?.();
        return { aborted: false, failed: false, transcript: '', sttResult: null, sttMs: 0, wavLen: 0, uplinkWav: Buffer.alloc(0), ensureUplinkWav: null, speakerMatch: null, asrTurnSummary: null };
      }

      let preparedWavResult = null;
      let wavPromise = null;
      const audioStats = { preDenoisePcm: null, postDenoisePcm: null, preDenoiseRmsDb: null, postDenoiseRmsDb: null };
      const runDenoisePcm16 = (pcm, opts) => {
        audioStats.preDenoisePcm = Buffer.from(pcm);
        audioStats.preDenoiseRmsDb = computePcm16RmsDb(pcm);
        const res = audioFrontend.processUtterancePcm16(pcm, opts);
        audioStats.postDenoisePcm = Buffer.from(res.pcm);
        audioStats.postDenoiseRmsDb = computePcm16RmsDb(res.pcm);
        denoise = updateLastDenoiseDiagnostics(lastDiagnostics, { denoiseMs: res.latencyMs, denoiseBackend: res.backend, denoiseApplied: Boolean(res.denoised), denoiseChunks: res.denoised ? 1 : 0, denoiseMode: 'utterance' });
        return res.pcm;
      };
      const ensureUplinkWav = () => {
        if (!wavPromise) {
          wavPromise = prepareUplinkWav(rawChunks, device, { codec: audioCodec, preprocessPcm16: runDenoisePcm16, logger }).then((built) => {
            preparedWavResult = built;
            if (built?.wav?.length) { wavLen = built.wav.length; lastDiagnostics.lastSttBytes = wavLen; }
            return built;
          });
        }
        return wavPromise;
      };

      const wantVoiceprint = hasEnrolledSpeakerProfiles(speakerProfiles)
        && (typeof speakerProfiles?.getGatePolicy !== 'function' || speakerProfiles.getGatePolicy() !== 'off');
      let wav = null;
      let contentType = 'audio/wav';
      if (!asrSession) {
        const built = await ensureUplinkWav();
        wav = built?.wav || Buffer.alloc(0);
        contentType = built?.contentType || 'audio/wav';
        if (wav.length === 0) return { aborted: false, failed: false, transcript: '', sttResult: null, sttMs: 0, wavLen: 0, uplinkWav: wav, ensureUplinkWav, speakerMatch: null, asrTurnSummary: null };
      }

      const sttStart = Date.now();
      let streamErr = null;
      const runVoiceprintPipeline = async () => {
        if (!wantVoiceprint) return null;
        const maxVpChunks = Math.max(1, Math.ceil(6000 / Math.max(10, Number(device?.audioFrameDurationMs) || 60)));
        const maxVpBytes = Math.max(8000, Math.min(48000, Math.floor(Number(device?.audioSampleRate) || 16000))) * Math.max(1, Math.min(2, Math.floor(Number(device?.audioChannels) || 1))) * 12;
        const useCappedVp = Boolean(asrSession) && ((device?.audioFormat === 'opus' && rawChunks.length > maxVpChunks) || (device?.audioFormat !== 'opus' && rawChunkBytes > maxVpBytes));
        const vpBuilt = useCappedVp
          ? await prepareUplinkWav(device?.audioFormat === 'opus' ? rawChunks.slice(0, maxVpChunks) : rawChunks, device, {
            codec: audioCodec, logger,
            preprocessPcm16: (pcm, opts) => runDenoisePcm16(pcm.length > maxVpBytes ? pcm.subarray(0, maxVpBytes) : pcm, opts),
          })
          : (preparedWavResult || await ensureUplinkWav());
        const vpWav = vpBuilt?.wav;
        if (!vpWav || vpWav.length === 0) return null;
        if (!wav && !useCappedVp) { wav = vpWav; contentType = vpBuilt?.contentType || 'audio/wav'; }
        return speakerProfiles.identify(vpWav, { stickyKey: device?.id || '' });
      };
      const [streamRes, idRes] = await Promise.all([
        asrSession ? asrSession.finish({ signal: abortController.signal }).catch((err) => { streamErr = err; return null; }) : Promise.resolve(null),
        runVoiceprintPipeline().catch(() => null),
      ]);
      if (idRes && typeof idRes === 'object' && idRes.reason !== 'gate_off' && idRes.reason !== 'no_profiles') {
        const vpInfo = typeof speakerProfiles?.getInfo === 'function' ? speakerProfiles.getInfo() : null;
        lastDiagnostics.lastSpeaker = {
          name: idRes.speakerName || '',
          score: Number.isFinite(idRes.score) ? Math.round(idRes.score * 1000) / 1000 : null,
          minScore: Number.isFinite(idRes.minScore) ? idRes.minScore : (Number.isFinite(vpInfo?.minScore) ? vpInfo.minScore : null),
          matched: Boolean(idRes.matched),
          shouldDrop: Boolean(idRes.shouldDrop),
          gatePolicy: idRes.gatePolicy || vpInfo?.gatePolicy || (typeof speakerProfiles?.getGatePolicy === 'function' ? speakerProfiles.getGatePolicy() : '') || '',
          at: new Date().toISOString(),
        };
      }
      lastStreamRes = streamRes;
      if (!wav) {
        denoise = updateLastDenoiseDiagnostics(lastDiagnostics, { denoiseMs: 0, ...streamRes?.metrics });
        const streamPcmBytes = Number(streamRes?.metrics?.audioBytes ?? streamRes?.audioBytes) || 0;
        wavLen = streamPcmBytes > 0 ? streamPcmBytes + 44 : rawChunkBytes;
        lastDiagnostics.lastSttBytes = wavLen;
      }

      const streamProvider = String(asrSession?.backend || streamRes?.provider || streamErr?.provider || '').trim().toLowerCase().replace(/-ws$/, '');
      const configuredAsr = String(getAsrProvider() || '').trim().toLowerCase();
      const activeAsr = (streamProvider === 'volcengine' || streamProvider === 'azure') ? streamProvider : configuredAsr;
      lastAttemptedAsr = activeAsr;
      const streamOk = Boolean(!streamErr && streamRes?.ok && String(streamRes.text || '').trim());
      let usedFallback = false;
      let sttResult = null;

      const resolveAutoRestFallbackProvider = () => {
        if (configuredAsr !== 'auto' || !speechProvider?.configured) return '';
        if (typeof speechProvider.resolveAsrProvider === 'function') {
          const candidate = speechProvider.resolveAsrProvider({ restOnly: true });
          if (candidate === 'azure') return 'azure';
        }
        return '';
      };

      const transcribeWithLazyWav = async (providerOverride = '') => {
        const built = preparedWavResult || await ensureUplinkWav();
        const targetWav = built?.wav || Buffer.alloc(0);
        if (targetWav.length === 0) return { text: '' };
        wav = targetWav;
        contentType = built?.contentType || 'audio/wav';
        return speechProvider.transcribe(targetWav, {
          contentType,
          ...(providerOverride ? { provider: providerOverride } : {}),
        });
      };

      const recordNoFinalFiltered = (res) => {
        if (res?.reason === 'no_final_phrase') recordFiltered?.({ at: new Date().toISOString(), kind: 'noise_filter', speakerName: '', score: null, minScore: null, reason: 'no_final_phrase', transcriptPreview: String(res.lastPartial || '').slice(0, 60) });
      };
      if (activeAsr === 'volcengine') {
        if (streamOk) {
          sttResult = streamRes;
        } else if (isEmptyStreamSilence(streamRes, streamErr)) {
          sttResult = { text: '', provider: 'volcengine-ws' };
          recordNoFinalFiltered(streamRes);
        } else if (streamErr || streamRes?.error || (streamRes && !streamRes.ok)) {
          if (streamRes?.reason === 'aborted' && abortController.signal.aborted) return { aborted: true };
          const volcErr = toStreamError(streamErr, streamRes, 'volcengine');
          const restFallback = resolveAutoRestFallbackProvider();
          if (restFallback) {
            recordAsrFailureOnce('volcengine', volcErr);
            lastAttemptedAsr = restFallback; usedFallback = true;
            sttResult = await transcribeWithLazyWav(restFallback);
          } else { throw volcErr; }
        } else {
          // Volcengine only supports streaming WebSocket ASR; never mask with invalid REST /api/speech/stt.
          const restFallback = resolveAutoRestFallbackProvider();
          if (restFallback) {
            lastAttemptedAsr = restFallback; usedFallback = true;
            sttResult = await transcribeWithLazyWav(restFallback);
          } else {
            const err = new Error('Volcengine streaming ASR session is unavailable');
            err.code = 'STREAMING_ASR_UNAVAILABLE'; err.provider = 'volcengine';
            throw err;
          }
        }
      } else if (streamOk) {
        sttResult = streamRes;
      } else if (asrSession && isEmptyStreamSilence(streamRes, streamErr)) {
        sttResult = { text: '', provider: streamRes?.provider || `${activeAsr || 'azure'}-ws` };
        recordNoFinalFiltered(streamRes);
      } else if (asrSession && (streamErr || (streamRes && !streamRes.ok)) && isNonRetriableAsrError(streamErr, streamRes)) {
        throw toStreamError(streamErr, streamRes, activeAsr || 'azure');
      } else if (speechProvider?.configured) {
        usedFallback = Boolean(asrSession && !streamOk);
        sttResult = await transcribeWithLazyWav();
      } else if (streamErr || (streamRes && !streamRes.ok && !isEmptyStreamSilence(streamRes, streamErr))) {
        if (streamRes?.reason === 'aborted' && abortController.signal.aborted) return { aborted: true };
        throw toStreamError(streamErr, streamRes, activeAsr);
      }

      const transcript = String(sttResult?.text || '').trim();
      const succeededProvider = String(sttResult?.provider || activeAsr || '').trim().toLowerCase().replace(/-ws$/, '');
      if (succeededProvider && (transcript || streamOk || sttResult)) {
        speechProvider?.recordAsrSuccess?.(succeededProvider);
      }
      const sttMs = Date.now() - sttStart;
      const asrTurnSummary = recordGatewayAsrTurn(asrTelemetry, {
        streamRes, sttResult, usedFallback, sttMs, wavLen, transcript, speechProvider,
        vadMethod: lastDiagnostics.lastVadMethod, denoise, preDenoiseRmsDb: audioStats.preDenoiseRmsDb, postDenoiseRmsDb: audioStats.postDenoiseRmsDb,
      });
      lastDiagnostics.lastSttText = transcript.slice(0, 200);
      lastDiagnostics.lastSttAt = new Date().toISOString();
      lastDiagnostics.lastSttError = null;
      syncDiagnosticsLastError(lastDiagnostics);
      return { aborted: false, failed: false, transcript, sttResult, sttMs, wavLen, uplinkWav: wav, ensureUplinkWav, speakerMatch: idRes, asrTurnSummary, audioStats };
    } catch (err) {
      asrSession?.abort?.();
      if (abortController.signal.aborted) return { aborted: true };
      if (livenessProbePromise) {
        const alive = await livenessProbePromise;
        if (!alive || abortController.signal.aborted || device.conn.readyState !== 'open') return { aborted: true };
      }
      telemetry.sttErrors += 1;
      const errProvider = String(err?.provider || lastAttemptedAsr || getAsrProvider() || '').trim().toLowerCase().replace(/-ws$/, '');
      recordAsrFailureOnce(errProvider, err);
      const classified = classifySpeechError(err, { stage: 'stt', provider: errProvider });
      recordGatewayAsrTurn(asrTelemetry, {
        streamRes: lastStreamRes, sttMs: Date.now() - turnStartedAt, wavLen, speechProvider,
        vadMethod: lastDiagnostics.lastVadMethod, denoise, error: err,
      });
      lastDiagnostics.lastSttError = classified;
      lastDiagnostics.lastError = classified.summary;
      logger.warn?.(`[stackchan-gateway] STT failed (${classified.summary}): ${err?.message || err}`);
      stage.updateSubtitle({
        author: '语音识别异常',
        text: classified.userMessage,
        emotion: 'sad',
        session: sessionRouter.getActiveSession(),
      });
      await speakErrorWithNetworkFallback({ networkAlert, speakToDevice, device, message: classified.userMessage, err, signal: abortController.signal });
      return { aborted: false, failed: true };
    }
  }

  async function reportTurnError({ err, device, sessionId, hostId }) {
    const turnErr = formatTurnError(err, {
      sessionId: sessionId || sessionRouter.getActiveSession()?.sessionId || '',
      hostId: hostId || (typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding()?.hostId || '' : ''),
    });
    lastDiagnostics.lastTurnError = turnErr;
    lastDiagnostics.lastError = turnErr.summary;
    logger.warn?.(
      `[stackchan-gateway] turn error (${turnErr.summary}) [session=${turnErr.sessionId || '-'} host=${turnErr.hostId || '-'}]: ${err?.message || err}`,
    );
    stage.updateSubtitle({
      author: '对话异常',
      text: turnErr.userMessage,
      emotion: 'sad',
      session: sessionRouter.getActiveSession(),
    });
    await speakErrorWithNetworkFallback({ networkAlert, speakToDevice, device, message: turnErr.userMessage, err });
  }

  return async function handleListenStop(device, msg) {
    const inlineText = String(msg?.text || '').trim();
    const savedPrefix = String(device.continuationPrefix || '').trim();
    device.continuationPrefix = '';
    const vadHadSpeech = Boolean(device.vad?.hasSpeech?.());
    const wasAsrDeferred = Boolean(device.asrDeferred);
    const idleFramesSinceNoSpeech = Number(device.idleFramesSinceNoSpeech || 0);
    device.asrDeferred = false;
    device.idleFramesSinceNoSpeech = 0;

    if (!device.listening && device.audioChunks.length === 0 && !inlineText && !savedPrefix) {
      stopContinuationWatch?.(device);
      abortDeviceAsr(device);
      releaseDialogFocus(device, 'empty');
      return;
    }
    stopDeviceVad(device);
    stopContinuationWatch?.(device);
    const asrSession = device.asrSession;
    device.asrSession = null;
    device.listening = false;
    if (captureCameraOnListen && supportsStackChanFrames(device)) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.OFF_CAMERA));
    }

    const explicitStop = !msg?.vadReason;
    const vadReason = String(msg?.vadReason || 'manual');
    device.lastVadReason = vadReason;
    lastDiagnostics.lastVadReason = vadReason;
    if (explicitStop) {
      device.continuationCount = 0;
      device.continuationMode = false;
    }

    const rawChunks = device.audioChunks;
    device.audioChunks = [];
    device.audioBytes = 0;

    if (vadReason === 'no_speech' && !inlineText && !savedPrefix) {
      asrSession?.abort?.();
      if (isContinuousListen(device.mode) && !explicitStop && device.conn.readyState === 'open') {
        resumeAutoListening(device);
        return;
      }
      if (device.conn.readyState === 'open') hardwareCtrl.setFeedbackState(device, 'idle');
      releaseDialogFocus(device, 'no_speech');
      schedulePostTurn('no_speech');
      return;
    }

    acquireDialogFocus?.(device);
    device.activeTurnAbort?.abort(new Error('Superseded by new turn'));
    const abortController = new AbortController();
    device.activeTurnAbort = abortController;
    device.activeTurnSessionId = '';
    device.activeTurnId = '';
    hardwareCtrl.setFeedbackState(device, 'thinking');

    const turnStartedAt = Date.now();
    const frameMs = Math.max(10, Number(device?.audioFrameDurationMs) || 60);
    const priorAudioMs = Math.max(Number(msg?.vadMeta?.speechDurationMs) || 0, rawChunks.length * frameMs);
    const livenessProbePromise = startInactivityProbe({ device, vadReason, timeoutMs: inactivityProbeTimeoutMs,
      attempts: inactivityProbeAttempts, signal: abortController.signal, logger });
    let sttMs = 0, wavLen = 0, uplinkWav = null, ensureUplinkWav = null, speakerMatch = null, asrTurnSummary = null, audioStats = null;
    let currentTurnSessionId = '', currentTurnHostId = '', currentTurnId = '';
    let resolvedTranscript = '';
    let continuationTriggered = false;
    let cueHandle = null;
    let thinkingProgress = null;
    let effectiveAsrSession = asrSession;
    const stopActiveCue = async () => {
      thinkingProgress?.stop?.();
      thinkingProgress = null;
      if (!cueHandle) return;
      const h = cueHandle;
      cueHandle = null;
      h.cancel();
      await h.waitForIdle();
    };
    const canWatchContinuation = !explicitStop
      && !(vadReason === 'no_speech' && savedPrefix)
      && isContinuousListen(device.mode)
      && (vadReason === 'silence' || vadReason === 'inactivity')
      && getDevicePipelineMode(device) === 'agent'
      && !werewolf.isActive()
      && typeof startContinuationWatch === 'function'
      && typeof resumeContinuationListening === 'function';
    let turnWatch = null;
    const disarmOwnWatch = () => {
      if (turnWatch) stopContinuationWatch?.(device, turnWatch);
    };
    const resetIfOwner = () => {
      disarmOwnWatch();
      if (device.activeTurnAbort === abortController) {
        resetContinuationState?.(device);
      }
    };
    if (canWatchContinuation) {
      turnWatch = startContinuationWatch(device, {
        onContinued: (carriedChunks) => {
          if (continuationTriggered || abortController.signal.aborted || device.activeTurnAbort !== abortController) return;
          const livePartial = String(device.lastPartialTranscript || '').trim();
          const hasSegmentPartial = Boolean(livePartial && livePartial !== savedPrefix);
          const preSttFallback = hasSegmentPartial
            ? (savedPrefix && !livePartial.startsWith(savedPrefix) ? joinContinuationTranscript(savedPrefix, livePartial) : livePartial)
            : '';
          if (!resolvedTranscript && typeof computePreSttMergePlan === 'function') {
            const plan = computePreSttMergePlan(device, {
              rawPrefixChunks: rawChunks,
              carriedChunks,
              fallbackPrefixText: preSttFallback,
            });
            if (!plan.canProceed) {
              logger?.info?.('[stackchan-gateway] Skipping pre-STT continuation merge: audio budget exceeded with no partial fallback');
              return;
            }
          }
          continuationTriggered = true;
          telemetry.continuations = (telemetry.continuations || 0) + 1;
          lastDiagnostics.lastContinuationAt = new Date().toISOString();
          logger?.info?.(
            `[stackchan-gateway] User continued speaking pre-TTS (sttDone=${Boolean(resolvedTranscript)}, carriedFrames=${carriedChunks.length})`,
          );
          const sessionToStop = device.activeTurnSessionId || currentTurnSessionId || '';
          const turnIdToStop = device.activeTurnId || currentTurnId || '';
          const activeCue = cueHandle;
          cueHandle = null;
          activeCue?.cancel?.();
          thinkingProgress?.stop?.();
          thinkingProgress = null;
          device.activeTurnAbort = null;
          device.activeTurnSessionId = ''; device.activeTurnId = '';
          abortController.abort(new Error('User continued speaking'));
          effectiveAsrSession?.abort?.();
          void stopVoiceTurn(sessionToStop, turnIdToStop, 'continuation_merge');
          if (resolvedTranscript) {
            resumeContinuationListening(device, {
              carriedChunks,
              prefixText: resolvedTranscript,
              priorAudioMs,
            });
          } else {
            resumeContinuationListening(device, {
              carriedChunks,
              prefixText: savedPrefix,
              fallbackPrefixText: preSttFallback,
              priorAudioMs,
              rawPrefixChunks: rawChunks,
            });
          }
        },
      });
    }
    try {
      let transcript = inlineText;
      let sttResult = null;
      let skipIdleDeferredStt = false;
      if (wasAsrDeferred && !effectiveAsrSession && !transcript && !(vadReason === 'no_speech' && savedPrefix) && rawChunks.length > 0) {
        if (!vadHadSpeech && idleFramesSinceNoSpeech === 0) {
          skipIdleDeferredStt = true;
        } else if (typeof createDeferredAsrSession === 'function') {
          effectiveAsrSession = createDeferredAsrSession(device, rawChunks);
        }
      }
      if (!transcript && !skipIdleDeferredStt && !(vadReason === 'no_speech' && savedPrefix) && rawChunks.length > 0 && (speechProvider?.configured || effectiveAsrSession)) {
        const sttOut = await runUtteranceStt({ device, rawChunks, asrSession: effectiveAsrSession, abortController, turnStartedAt, livenessProbePromise });
        if (sttOut.aborted || sttOut.failed || continuationTriggered) return;
        ({ transcript, sttResult, sttMs, wavLen, uplinkWav, ensureUplinkWav, speakerMatch, asrTurnSummary, audioStats } = sttOut);
      } else {
        effectiveAsrSession?.abort?.();
      }
      if (abortController.signal.aborted || continuationTriggered) return;

      if (livenessProbePromise) {
        const alive = await livenessProbePromise;
        if (!alive || abortController.signal.aborted || continuationTriggered || device.conn.readyState !== 'open') {
          resetIfOwner();
          return;
        }
      }

      const peakRmsDb = rmsToDbfs(lastDiagnostics?.peakVadRms);
      const recordTrace = (baseRecord) => (doaTelemetry ? doaTelemetry.recordTurnTraceAsync({ device, turnTrace, baseRecord, speakerGaze, hardwareCtrl }) : turnTrace?.record?.(baseRecord));
      const diagChunksSnapshot = (!audioStats?.preDenoisePcm && rawChunks.length > 0) ? rawChunks.slice() : null;
      const prepareDiagPcm = diagChunksSnapshot
        ? async () => {
          let prePcm = null, postPcm = null;
          const devSnap = { audioFormat: device.audioFormat, audioSampleRate: device.audioSampleRate, audioChannels: device.audioChannels, audioFrameDurationMs: device.audioFrameDurationMs };
          await prepareUplinkWav(diagChunksSnapshot, devSnap, {
            codec: audioCodec, logger,
            preprocessPcm16: (pcm, opts) => { prePcm = Buffer.from(pcm); const res = audioFrontend.processUtterancePcm16(pcm, opts); postPcm = Buffer.from(res.pcm); return res.pcm; },
          });
          return { prePcm, postPcm };
        }
        : null;
      const logTrace = (decision, decisionReason = '', agent = null) => {
        const durMs = asrTurnSummary?.audioDurationMs ?? (wavLen > 0 ? Math.round((wavLen / 32000) * 1000) : 0);
        const diagAudio = audioDiagSampler?.enqueueCapture?.({
          decision, reason: decisionReason, durationMs: durMs, transcript,
          prePcm: audioStats?.preDenoisePcm, postPcm: audioStats?.postDenoisePcm, preparePcm: prepareDiagPcm,
          sampleRate: device?.audioSampleRate || 16000, channels: device?.audioChannels || 1,
          meta: { deviceId: device.id, vadMethod: lastDiagnostics?.lastVadMethod || '', asrProvider: asrTurnSummary?.asrProvider || '', lastPartial: asrTurnSummary?.lastPartial || '' },
        }) || null;
        return recordTrace({
          turnId: currentTurnId, sessionId: currentTurnSessionId, deviceId: device.id, listenState: listenMode?.getState?.(device.id)?.mode || 'ambient',
          ...buildEnrichedTurnTraceFields({ asrTurnSummary, lastDiagnostics, wavLen, sttMs, peakRmsDb, transcript, savedPrefix, diagAudio, audioStats }),
          speaker: { name: speakerMatch?.speakerName || '', score: speakerMatch?.score ?? null, minScore: speakerMatch?.minScore ?? null, gatePolicy: speakerProfiles?.getStatus?.()?.gatePolicy || '' },
          decision, decisionReason, ...(agent ? { agent } : {}),
        });
      };
      const isNoiseOrEmpty = !transcript || (!inlineText && isLikelyBackgroundNoiseTranscript(transcript));
      if (isNoiseOrEmpty && savedPrefix) {
        transcript = savedPrefix;
        disarmOwnWatch();
      } else if (!isNoiseOrEmpty && savedPrefix) {
        transcript = joinContinuationTranscript(savedPrefix, transcript);
      } else if (!transcript) {
        device.conn.sendJson(buildSttMessage('')); disarmOwnWatch();
        logTrace('empty_asr', asrTurnSummary?.reason || 'empty_transcript');
        if (isContinuousListen(device.mode) && !explicitStop && device.conn.readyState === 'open') { resumeAutoListening(device); return; }
        hardwareCtrl.setFeedbackState(device, 'idle'); return;
      } else if (!inlineText && isLikelyBackgroundNoiseTranscript(transcript)) {
        device.pendingReboot = null;
        device.conn.sendJson(buildSttMessage(transcript)); disarmOwnWatch();
        telemetry.noiseFiltered = (telemetry.noiseFiltered || 0) + 1;
        lastDiagnostics.lastNoiseDroppedText = transcript.slice(0, 40);
        lastDiagnostics.lastNoiseDroppedAt = new Date().toISOString();
        recordFiltered?.({ at: lastDiagnostics.lastNoiseDroppedAt, kind: 'noise_filter', speakerName: '', score: null, minScore: null, reason: 'background_noise', transcriptPreview: String(transcript || '').slice(0, 60) });
        logTrace('noise_filtered', 'background_noise');
        logger?.info?.(`[stackchan-gateway] Filtered ASR noise transcript: "${transcript.slice(0, 40)}"`);
        if (isContinuousListen(device.mode) && !explicitStop && device.conn.readyState === 'open') { resumeAutoListening(device); return; }
        hardwareCtrl.setFeedbackState(device, 'idle'); return;
      }

      resolvedTranscript = transcript;
      if (abortController.signal.aborted || continuationTriggered) return;
      device.conn.sendJson(buildSttMessage(transcript));

      const effectivePipelineMode = getDevicePipelineMode(device);
      if (effectivePipelineMode === 'stt_only' || effectivePipelineMode === 'echo') device.pendingReboot = null;
      if (effectivePipelineMode === 'stt_only') {
        resetIfOwner();
        hardwareCtrl.setFeedbackState(device, 'idle');
        return;
      }
      if (effectivePipelineMode === 'echo') {
        resetIfOwner();
        const echoText = `听到你说：${transcript}`;
        if (!device.pipelineModeOverride) {
          clearStaleWerewolfUi();
          stage.updateSubtitle({ author: 'StackChan (Echo)', text: echoText, emotion: 'happy', session: sessionRouter.getActiveSession() });
        }
        await speakToDevice(device, echoText, { emotion: 'happy', signal: abortController.signal });
        return;
      }

      const pendingPowerOffActive = Boolean(device.pendingPowerOff && Number(device.pendingPowerOff.expiresAt || 0) > Date.now());
      const layer1Cmd = resolveRebootConfirmation(device, (pendingRebootActive) => parseLayer1VoiceCommand(transcript, {
        sessionRouter, parseSpeechVoiceCommand, parseStageVoiceControl,
        homeworkActive: Boolean(homework?.isActive?.()),
        werewolfActive: Boolean(werewolf?.isActive?.()),
        pendingPowerOffActive, pendingRebootActive,
      }));
      if (device.pendingPowerOff && !(layer1Cmd.matched && layer1Cmd.type === 'power' && (layer1Cmd.action === 'power_off_confirm' || layer1Cmd.action === 'power_off_cancel'))) {
        device.pendingPowerOff = null;
      }
      const applySilentVisualCue = (kind, { isPassive = false, reason = '', silentReason = '' } = {}) => {
        const curMode = listenMode?.getState?.(device.id)?.mode || 'ambient';
        const passiveActive = isPassive || kind === 'passive_skip' || curMode === 'passive';
        const fbState = passiveActive ? 'passive' : 'silent';
        const summary = formatSilentStatusSummary({
          kind, reason, silentReason, listenState: curMode,
          speakerName: speakerMatch?.speakerName || '',
          speakerScore: Number.isFinite(speakerMatch?.score) ? speakerMatch.score : null,
          isPassive: passiveActive,
        });
        if (isContinuousListen(device.mode) && !explicitStop && device.conn.readyState === 'open') {
          resumeAutoListening(device, { feedbackState: fbState });
        } else {
          hardwareCtrl.setFeedbackState(device, passiveActive ? 'passive' : 'idle');
        }
        hardwareCtrl.showScreenBubble?.(device, summary.bubble);
        stage?.updateSubtitle?.({ author: 'StackChan (旁听)', text: summary.detail, emotion: 'neutral', session: sessionRouter.getActiveSession() });
        return summary;
      };
      const finishFiltered = (kind, traceDecision, reason, sp = {}) => {
        recordFiltered?.({ at: new Date().toISOString(), kind, speakerName: sp.name ?? (speakerMatch?.speakerName || ''), score: sp.score ?? (Number.isFinite(speakerMatch?.score) ? speakerMatch.score : null), minScore: sp.minScore ?? null, reason, transcriptPreview: String(transcript || '').slice(0, 60) });
        logTrace(traceDecision, reason);
        resetIfOwner();
        applySilentVisualCue(kind, { reason });
      };
      const privacyStop = layer1Cmd.command === 'vision_watch' && ['pause', 'stop'].includes(layer1Cmd.action);
      if (speakerMatch?.shouldDrop && !privacyStop && layer1Cmd.type !== 'voiceprint' && !isActionableRebootVoiceCommand(layer1Cmd)) {
        finishFiltered('voiceprint_drop', 'voiceprint_dropped', speakerMatch.reason || 'unmatched_speaker', { minScore: Number.isFinite(speakerMatch.minScore) ? speakerMatch.minScore : null });
        return;
      }

      const isPreemptingLayer1 = Boolean(
        layer1Cmd.matched && (
          (layer1Cmd.command === 'werewolf_control' && layer1Cmd.action === 'stop')
          || layer1Cmd.command === 'vision_watch'
          || layer1Cmd.command === 'stop_speaking'
          || (layer1Cmd.command === 'media' && (layer1Cmd.action === 'pause' || layer1Cmd.action === 'skip'))
          || (layer1Cmd.command === 'listen_mode' && (layer1Cmd.action === 'quiet_lock' || layer1Cmd.action === 'passive'))
          || layer1Cmd.command === 'set_volume'
          || layer1Cmd.type === 'power'
        ),
      );
      if (werewolf.isActive() && !isPreemptingLayer1 && (werewolf.getState().isHumanTurn || /^(?:请|帮我)?(?:退出|结束|停止|关闭|不玩|别玩)\s*(?:狼人杀|游戏|播报)/i.test(transcript))) {
        device.pendingPowerOff = null; resetIfOwner();
        logTrace('werewolf_turn', 'werewolf_active');
        const wwRes = await werewolf.handleVoiceInput(transcript);
        if (wwRes?.unbound) clearWerewolfUi();
        return;
      }

      if (layer1Cmd.matched) {
        resetIfOwner();
        ambientGate?.clearPendingDefer?.(device.id);
        if (layer1Cmd.type === 'power' && layer1Cmd.action === 'sleep') abortDeviceAsr(device);
        if (layer1Cmd.type === 'voiceprint' && layer1Cmd.action === 'enroll' && (!uplinkWav || uplinkWav.length === 0) && typeof ensureUplinkWav === 'function') {
          const built = await ensureUplinkWav().catch(() => null);
          if (built?.wav?.length) uplinkWav = built.wav;
        }
        const execRes = await executeLayer1VoiceCommand(layer1Cmd, {
          device, signal: abortController.signal, stage, werewolf, unbindWerewolf, homework, musicPlayer, homeAssistant, visionWatch, audioFocus, sessionRouter, hubClient, speakerGaze, speakerProfiles, speakerMatch, listenMode, ambientGate, hardwareCtrl, requestDeviceReboot, resumeAutoListening, timezone, sleepDelayMs, lastUplinkWav: uplinkWav,
          getSpeechProvider, getSpeechVoice, setSpeechProvider, getSpeedPreset, setSpeedPreset, getVolume, setVolume, speakToDevice, buildEmotionMessage,
          setIdle: () => hardwareCtrl.setFeedbackState(device, 'idle'), logger,
        });
        if (execRes) { logTrace('layer1_cmd', layer1Cmd.action === 'quiet_lock' ? 'quiet_lock' : (layer1Cmd.command || layer1Cmd.type || 'matched')); return; }
      }

      if (listenMode?.shouldSkipAgentInPassive?.(device.id, transcript)) {
        ambientGate?.recordAmbientContext?.(device.id, { transcript, reason: 'passive_listen_mode', category: 'passive', speaker: speakerMatch?.speakerName || '' });
        finishFiltered('passive_skip', 'passive_skip', 'passive_listen_mode');
        return;
      }

      if (ambientGate) {
        const gateRes = ambientGate.evaluate({ deviceId: device.id, transcript, listenState: listenMode?.getState?.(device.id)?.mode || 'ambient', speaker: speakerMatch?.speakerName || '' });
        if (gateRes.action === 'DROP' || gateRes.action === 'DEFER') {
          const kind = gateRes.action === 'DEFER' ? 'ambient_defer' : 'ambient_drop';
          finishFiltered(kind, kind, gateRes.reason);
          return;
        }
        if (gateRes.effectiveTranscript && gateRes.effectiveTranscript !== transcript) {
          transcript = gateRes.effectiveTranscript;
          resolvedTranscript = transcript;
        }
      }

      const resolved = await resolveTargetSession();
      if (!resolved.ok) {
        resetIfOwner();
        await speakToDevice(device, '请先绑定目标会话或算力节点', { emotion: 'neutral', signal: abortController.signal });
        return;
      }

      clearStaleWerewolfUi();
      hardwareCtrl.setFeedbackState(device, 'thinking');
      const keyframes = visionBuffer.sampleFrames({ maxFrames: maxKeyframesPerTurn });
      const cb = typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null;
      const turnExec = resolveTurnExecutionOptions({ computeBinding: cb, transcript, deepModel });
      const agentDispatchAt = Date.now();
      thinkingProgress = createThinkingProgressTracker({ device, hardwareCtrl, stage, sessionRouter, startedAt: agentDispatchAt, shouldSuppressHardware: () => Boolean(cueHandle?.fired?.()), logger });
      thinkingProgress.start();
      currentTurnSessionId = resolved.sessionId || '';
      currentTurnHostId = cb?.hostId || '';
      if (resolved.sessionId && typeof hubClient?.prewarmPubSub === 'function') {
        void hubClient.prewarmPubSub(resolved.sessionId).catch(() => {});
      }
      cueHandle = thinkingCue?.startTurnCue?.({
        device,
        signal: abortController.signal,
        volume: hardwareCtrl.getVolume(),
        isDeepOrTool: turnExec.effectivePreset === 'deep' || turnExec.toolEscaped,
        allowPlayback: !canWatchContinuation || (device.voiceBargeIn && device.mode === 'realtime'),
      }) || null;
      const hwPromptHint = homework?.isActive?.() ? (homework.getPromptHint?.() || '') : '';
      if (homework?.isActive?.()) homework.recordQuestion?.(transcript);
      const combinedPresetHint = [turnExec.promptHint, hwPromptHint].filter(Boolean).join('\n');
      const prevPromptTurns = sessionPromptTurns.get(resolved.sessionId) || 0;
      const useCompactPrompt = prevPromptTurns > 0 && (prevPromptTurns % FULL_VOICE_PROMPT_EVERY_N_TURNS) !== 0;
      const effectiveBindingForTelemetry = turnExec.model ? { ...(cb || {}), model: turnExec.model } : cb;
      const dispatched = await dispatchTurnWithPhaseFollow({
        sessionId: resolved.sessionId,
        keyframes,
        turnOpts: {
          prompt: buildVoiceTurnPrompt(transcript, {
            enabled: voicePromptHint, speakerCount: sttResult?.speakerCount || 0, formattedText: sttResult?.formattedText || '',
            speakerName: speakerMatch?.speakerName || '', presetHint: combinedPresetHint, compact: useCompactPrompt,
            capabilityHint: buildGatewayCapabilityHint({ smartHomeEnabled: Boolean(homeAssistant?.isEnabled?.()), neteaseEnabled: Boolean(neteaseMusic?.isEnabled?.()), neteaseLoggedIn: Boolean(neteaseMusic?.getAuthStatus?.()?.loggedIn) }),
            readonlyFrontDesk: true, ambientSilent: true, listenState: listenMode?.getState?.(device.id)?.mode || 'ambient', peakRmsDb,
          }),
          executionMode: turnExec.executionMode,
          ...(turnExec.disableSkills ? { disableSkills: true } : {}),
          ...(turnExec.model ? { model: turnExec.model } : {}),
          ...(turnExec.reasoningEffort ? { reasoningEffort: turnExec.reasoningEffort } : {}),
          ...(cb?.contextTier ? { contextTier: cb.contextTier } : {}),
        },
        hubClient,
        sessionRouter,
        device,
        signal: abortController.signal,
      });
      if (!dispatched || abortController.signal.aborted || continuationTriggered) {
        if (dispatched) void stopVoiceTurn(dispatched.sessionId, dispatched.turnId, continuationTriggered ? 'continuation_merge' : 'voice_barge_in');
        return;
      }
      currentTurnSessionId = dispatched.sessionId || currentTurnSessionId;
      currentTurnId = dispatched.turnId || '';
      device.activeTurnId = currentTurnId;
      const { reply, completed, silent = false, enterPassive = false, silentReason = '', spokenText = '', metrics: turnMetrics } = await runStreamingTurnReply({
        hubClient, sessionId: dispatched.sessionId, turnId: dispatched.turnId, device, signal: abortController.signal,
        stage, sessionRouter, speakToDevice, speechProvider, audioCodec, volume: hardwareCtrl.getVolume(),
        downlinkPacing, downlinkPrebufferFrames, hardwareCtrl, lastDiagnostics, telemetry,
        onBeforeFirstSpeech: async () => { await stopActiveCue(); },
        onToolEvent: (ev) => {
          cueHandle?.triggerToolCue?.(ev);
          thinkingProgress?.onToolEvent?.(ev);
        },
        onBackgroundTimeout: ({ sessionId: sid, turnId: tid, deviceId: did }) => backgroundTurnWatcher?.track?.({ deviceId: did, sessionId: sid, turnId: tid, transcript }),
        logger, agentDispatchAt,
      });
      if (continuationTriggered || abortController.signal.aborted) { logTrace(continuationTriggered ? 'continuation_merged' : 'aborted', continuationTriggered ? 'continuation_merge' : 'aborted'); return; }
      if (enterPassive) listenMode?.enterPassive?.(device.id, 'agent_directive');
      if (silent) {
        if (!enterPassive && listenMode?.getState?.(device.id)?.mode === 'active') listenMode?.exitActive?.(device.id);
        const baseSilentReason = enterPassive ? 'agent_passive_silent' : 'agent_silent_tag';
        const detailedReason = silentReason ? `${baseSilentReason}: ${silentReason}` : baseSilentReason;
        ambientGate?.recordAgentSilent?.(device.id, { transcript, reason: detailedReason, speaker: speakerMatch?.speakerName || '' });
        resetIfOwner();
        await stopActiveCue();
        recordFiltered?.({ at: new Date().toISOString(), kind: 'agent_silent', speakerName: speakerMatch?.speakerName || '', score: Number.isFinite(speakerMatch?.score) ? speakerMatch.score : null, minScore: null, reason: detailedReason, transcriptPreview: String(transcript || '').slice(0, 60) });
        logTrace('silent', detailedReason, { dispatched: true, reply: reply?.content || '', spoken: '', toolCalls: turnMetrics?.toolCalls ?? 0 });
        recordSessionPromptTurn(dispatched.sessionId || resolved.sessionId);
        applySilentVisualCue('agent_silent', { isPassive: enterPassive, reason: baseSilentReason, silentReason });
        return;
      }
      if (completed && !enterPassive) listenMode?.markReplied?.(device.id);
      logTrace(completed ? 'replied' : 'agent_incomplete', completed ? (enterPassive ? 'passive_ack' : 'ok') : (reply?.status || 'incomplete'), { dispatched: true, reply: reply?.content || '', spoken: spokenText || reply?.content || '', toolCalls: turnMetrics?.toolCalls ?? 0 });
      telemetry.turns += 1;
      if (typeof recordGatewayE2eTurn === 'function') {
        telemetry.lastTurn = recordGatewayE2eTurn(e2eTelemetry, {
          turnStartedAt, sttMs, wavLen, transcript, sttResult, asrTurnSummary, lastDiagnostics,
          computeBinding: effectiveBindingForTelemetry, speedPreset: turnExec.effectivePreset || cb?.speedPreset || '',
          executionMode: turnExec.executionMode, reasoningEffort: turnExec.reasoningEffort,
          speechProvider, reply, completed, turnMetrics,
        }).lastTurn;
      } else {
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
      if (!completed) return;
      const cachedReply = String(reply?.content || '').trim();
      if (cachedReply) device.lastAssistantReply = cachedReply;
      recordSessionPromptTurn(dispatched.sessionId || resolved.sessionId);
      lastDiagnostics.lastTurnError = null;
      syncDiagnosticsLastError(lastDiagnostics);
      if (!abortController.signal.aborted && reply.rolloverRecommendation?.recommended) {
        await maybeAutoRolloverAfterTurn({ sessionId: dispatched.sessionId, rolloverRecommendation: reply.rolloverRecommendation, sessionRouter, hubClient, logger, signal: abortController.signal });
      }
    } catch (err) {
      await stopActiveCue();
      if (!abortController.signal.aborted && !continuationTriggered) {
        await reportTurnError({ err, device, sessionId: currentTurnSessionId, hostId: currentTurnHostId });
      }
    } finally {
      await stopActiveCue();
      if (!continuationTriggered) {
        disarmOwnWatch();
        if (device.activeTurnAbort === abortController) {
          resetContinuationState?.(device);
          hardwareCtrl.stopPulse(device);
          device.activeTurnAbort = null;
          device.activeTurnSessionId = ''; device.activeTurnId = '';
          device.suppressAutoListenUntil = 0;
          if (!device.listening) {
            releaseDialogFocus(device, 'turn_end');
            schedulePostTurn('post_turn');
            if (device.mode === 'realtime') resumeAutoListening(device);
          }
        }
      }
    }
  };
}
