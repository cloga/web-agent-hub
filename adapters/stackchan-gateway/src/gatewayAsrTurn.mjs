import { STACKCHAN_MSG, encodeStackChanFrame, buildSttMessage, buildEmotionMessage } from './protocol.mjs';
import { createTurnCommandParser } from './bargeInGate.mjs';
import { resolveAutoRestFallbackProvider } from './streamingAsr.mjs';
import { classifySpeechError, syncDiagnosticsLastError, toStreamError, isEmptyStreamSilence, isNonRetriableAsrError } from './speechErrors.mjs';
import { speakErrorWithNetworkFallback } from './networkAlert.mjs';
import { isPendingRecallAlias, speakPendingRemainder, unspokenText } from './pendingTurnRecovery.mjs';
import { isContinuousListen, deferPlaybackListening } from './playbackBargeIn.mjs';
import { recordGatewayAsrTurn, updateLastDenoiseDiagnostics } from './asrTelemetry.mjs';
import { buildVoiceprintAttestation, createAsrDecisionTrace, createUtteranceAudioPrep, hasEnrolledSpeakerProfiles, prepareTurnVoiceprint, recordSpeakerDiagnostics, reportTurnError, recordAgentTurnTelemetry } from './asrTurnDiagnostics.mjs';
import { buildGatewayCapabilityHint, buildVoiceTurnPrompt, runStreamingTurnReply } from './streamingSpeaker.mjs';
import { resolveTurnExecutionOptions, isLikelyBackgroundNoiseTranscript } from './speedPresets.mjs';
import { rmsToDbfs, formatSilentStatusSummary, isUserRequestingPassive, isExplicitWakeOrDirectCall } from './turnTrace.mjs';
import { isMusicActive } from './musicOutputControl.mjs';
import { createThinkingProgressTracker } from './thinkingProgress.mjs';
import { backgroundTurnOptions } from './backgroundTurnWatcher.mjs';
import { isCompleteLongRequest, joinContinuationTranscript } from './vad.mjs';
import { resolveContinuationInput, takeContinuationPrefix } from './continuationWatch.mjs';
import { startInactivityProbe } from './wsLiveness.mjs';
import { isActionableRebootVoiceCommand, resolveRebootConfirmation } from './deviceReboot.mjs';
import { clearPendingFoodChoice } from './miniGames.mjs';
import { getPendingBirthdayBlow, clearBirthdayMode } from './birthdayMode.mjs';
import { clearPendingPlaceChoice } from './placeScenery.mjs';
import { getRiddlePromptHint } from './stumpedReaction.mjs';
import { evaluatePreemptingCommandGate, finishRejectedCommand, isPreemptingCommand } from './preemptingCommandGate.mjs';
import { executeLayer1VoiceCommand, dispatchTurnWithPhaseFollow, maybeAutoRolloverAfterTurn } from './voiceCommands.mjs';

const FULL_VOICE_PROMPT_EVERY_N_TURNS = 20;
const MAX_TRACKED_PROMPT_SESSIONS = 64;
const CONTINUATION_PREFIX_TTL_MS = 6_000;

export function createGatewayAsrTurnHandler({
  captureCameraOnListen, maxKeyframesPerTurn, voicePromptHint, deepModel = '',
  inactivityProbeTimeoutMs, inactivityProbeAttempts, sleepDelayMs = 150, timezone = '',
  continuationPrefixTtlMs: mergeWindowMs = CONTINUATION_PREFIX_TTL_MS,
  downlinkPacing, downlinkPrebufferFrames, supportsStackChanFrames,
  stopDeviceVad, abortDeviceAsr, createDeferredAsrSession = null, getTurnCapture = null,
  acquireDialogFocus = null, releaseDialogFocus, resumeAutoListening,
  startContinuationWatch = null, stopContinuationWatch = null, resetContinuationState = null,
  computePreSttMergePlan = null, resumeContinuationListening = null, schedulePostTurn,
  getDevicePipelineMode, getSpeechProvider, getAsrProvider, getSpeechVoice, setSpeechProvider,
  getSpeedPreset, setSpeedPreset, getVolume, setVolume,
  speechProvider, audioCodec, audioFrontend, asrTelemetry, audioDiagSampler = null, e2eTelemetry = null, recordGatewayE2eTurn = null,
  thinkingCue = null, networkAlert = null, backgroundTurnWatcher = null, voiceBgHandoffMs, speakerProfiles, speakerGaze,
  listenMode = null, ambientGate = null, turnTrace = null, doaTelemetry = null, hardwareCtrl, requestDeviceReboot, stage, sessionRouter, hubClient, visionWatch, gameCompanion,
  werewolf, unbindWerewolf, homework = null, musicOutput = null, neteaseMusic = null, homeAssistant = null, clearWerewolfUi, clearStaleWerewolfUi,
  audioFocus, visionBuffer, resolveTargetSession, speakToDevice, stopVoiceTurn,
  recordFiltered = null, lastDiagnostics, telemetry, logger, pendingTurnRecovery: recovery, bargeInGate,
}) {
  const continuationPrefixTtlMs = Math.max(30_000, mergeWindowMs);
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

  const musicActive = () => isMusicActive(musicOutput, audioFocus);
  const parseTurnCommand = createTurnCommandParser({ musicActive, sessionRouter, homework, werewolf, gameCompanion });
  bargeInGate?.configure({ recognize: runUtteranceStt, parseCommand: parseTurnCommand, musicActive });
  async function runUtteranceStt({ device, rawChunks, asrSession, capture, abortController, turnStartedAt, vadMethod, priorAudioMs, livenessProbePromise = null, accept }) {
    let lastAttemptedAsr = String(asrSession?.backend || getAsrProvider() || '').trim().toLowerCase().replace(/-ws$/, '');
    let lastStreamRes = null;
    let usedFallback = false;
    let wavLen = 0;
    const prep = createUtteranceAudioPrep({ rawChunks, device, codec: audioCodec, audioFrontend, capture, lastDiagnostics, logger });
    const ensureUplinkWav = prep.ensure;
    let denoise = prep.denoise, usingRest = !asrSession;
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

      const wantVoiceprint = hasEnrolledSpeakerProfiles(speakerProfiles)
        && (typeof speakerProfiles?.getGatePolicy !== 'function' || speakerProfiles.getGatePolicy() !== 'off');
      let wav = null;
      if (!asrSession) {
        const built = await ensureUplinkWav();
        wav = built?.wav || Buffer.alloc(0);
        wavLen = wav.length;
        if (wav.length === 0) return { aborted: false, failed: false, transcript: '', sttResult: null, sttMs: 0, wavLen: 0, uplinkWav: wav, ensureUplinkWav, speakerMatch: null, asrTurnSummary: null };
      }

      const sttStart = Date.now();
      let streamErr = null;
      const voiceprint = wantVoiceprint ? prepareTurnVoiceprint({
        streaming: Boolean(asrSession), rawChunks, rawChunkBytes, device, prep, codec: audioCodec, audioFrontend,
        speakerProfiles, signal: abortController.signal, logger,
      }) : null;
      const streamRes = asrSession
        ? await asrSession.finish({ signal: abortController.signal }).catch((err) => { streamErr = err; return null; })
        : null;
      lastStreamRes = streamRes;
      if (abortController.signal.aborted || streamRes?.reason === 'aborted' || streamErr?.name === 'AbortError') return { aborted: true };
      if (asrSession) {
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
      let sttResult = null;

      const transcribeWithLazyWav = async (providerOverride = '') => {
        usingRest = true;
        const built = prep.built || await ensureUplinkWav();
        const targetWav = built?.wav || Buffer.alloc(0);
        abortController.signal.throwIfAborted();
        if (targetWav.length === 0) return { text: '' };
        wavLen = targetWav.length;
        prep.recordCapture();
        denoise = updateLastDenoiseDiagnostics(lastDiagnostics, prep.denoise);
        wav = targetWav;
        usedFallback = Boolean(asrSession || providerOverride);
        if (providerOverride) lastAttemptedAsr = providerOverride;
        return speechProvider.transcribe(targetWav, {
          contentType: built?.contentType || 'audio/wav',
          ...(providerOverride ? { provider: providerOverride } : {}),
        });
      };

      const recordNoFinalFiltered = (res) => {
        if (!accept && res?.reason === 'no_final_phrase') recordFiltered?.({ at: new Date().toISOString(), kind: 'noise_filter', speakerName: '', score: null, minScore: null, reason: 'no_final_phrase', transcriptPreview: String(res.lastPartial || '').slice(0, 60) });
      };
      if (activeAsr === 'volcengine') {
        if (streamOk) {
          sttResult = streamRes;
        } else if (isEmptyStreamSilence(streamRes, streamErr)) {
          sttResult = { text: '', provider: 'volcengine-ws' };
          recordNoFinalFiltered(streamRes);
        } else if (streamErr || streamRes?.error || (streamRes && !streamRes.ok)) {
          const volcErr = toStreamError(streamErr, streamRes, 'volcengine');
          const restFallback = !streamRes?.metrics?.fallbackUsed && resolveAutoRestFallbackProvider(speechProvider, configuredAsr);
          if (restFallback) {
            recordAsrFailureOnce('volcengine', volcErr);
            sttResult = await transcribeWithLazyWav(restFallback);
          } else { throw volcErr; }
        } else {
          // Volcengine only supports streaming WebSocket ASR; never mask with invalid REST /api/speech/stt.
          const restFallback = resolveAutoRestFallbackProvider(speechProvider, configuredAsr);
          if (restFallback) {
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
        sttResult = await transcribeWithLazyWav();
      } else if (streamErr || (streamRes && !streamRes.ok && !isEmptyStreamSilence(streamRes, streamErr))) {
        throw toStreamError(streamErr, streamRes, activeAsr);
      }

      const transcript = String(sttResult?.text || '').trim();
      const succeededProvider = String(sttResult?.provider || activeAsr || '').trim().toLowerCase().replace(/-ws$/, '');
      if (succeededProvider && (transcript || streamOk || sttResult)) {
        speechProvider?.recordAsrSuccess?.(succeededProvider);
      }
      const sttMs = Date.now() - sttStart;
      const identify = await voiceprint;
      const idRes = identify ? await identify(sttResult) : null;
      if (accept && !accept({ transcript, sttResult, speakerMatch: idRes, audioMetrics: denoise })) return { aborted: true };
      recordSpeakerDiagnostics(lastDiagnostics, idRes, speakerProfiles);
      const asrTurnSummary = recordGatewayAsrTurn(asrTelemetry, {
        streamRes, sttResult, usedFallback, sttMs, wavLen, transcript, speechProvider,
        vadMethod, denoise,
        preDenoiseRmsDb: denoise?.rawRmsDb ?? null,
        postDenoiseRmsDb: denoise?.denoisedRmsDb ?? null,
        audioDurationMs: (usingRest ? prep.durationMs : streamRes?.metrics?.rawAudioDurationMs ?? streamRes?.metrics?.audioDurationMs) ?? priorAudioMs,
      });
      lastDiagnostics.lastSttText = transcript.slice(0, 200);
      lastDiagnostics.lastSttAt = new Date().toISOString();
      lastDiagnostics.lastSttError = null;
      syncDiagnosticsLastError(lastDiagnostics);
      return { aborted: false, failed: false, transcript, sttResult, sttMs, wavLen, uplinkWav: wav, ensureUplinkWav, speakerMatch: idRes, asrTurnSummary, audioMetrics: denoise };
    } catch (err) {
      asrSession?.abort?.();
      if (abortController.signal.aborted) return { aborted: true };
      if (accept) { telemetry.sttErrors += 1; return { failed: true }; }
      if (livenessProbePromise) {
        const alive = await livenessProbePromise;
        if (!alive || abortController.signal.aborted || device.conn.readyState !== 'open') return { aborted: true };
      }
      telemetry.sttErrors += 1;
      const errProvider = String(err?.provider || lastAttemptedAsr || getAsrProvider() || '').trim().toLowerCase().replace(/-ws$/, '');
      recordAsrFailureOnce(errProvider, err);
      const classified = classifySpeechError(err, { stage: 'stt', provider: errProvider });
      const asrTurnSummary = recordGatewayAsrTurn(asrTelemetry, {
        streamRes: lastStreamRes, usedFallback, sttMs: Date.now() - turnStartedAt, wavLen, speechProvider,
        ...(usedFallback ? { sttResult: { provider: errProvider } } : {}),
        vadMethod, denoise, error: err, audioDurationMs: (usingRest ? prep.durationMs : lastStreamRes?.metrics?.rawAudioDurationMs) ?? priorAudioMs,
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
      return { aborted: false, failed: true, asrTurnSummary };
    }
  }

  return async function handleListenStop(device, msg, attempt = null, verified = null) {
    const turnEntryAt = Date.now();
    const inlineText = attempt?.pending.transcript || String(msg?.text || '').trim();
    const { rawSavedPrefix, prefixAgeMs, prefixDispatched } = takeContinuationPrefix(device, turnEntryAt);
    let savedPrefix = prefixAgeMs > Math.max(65_000, continuationPrefixTtlMs) ? '' : rawSavedPrefix;
    let hasEarlierAudio = Boolean(savedPrefix || device.continuationMode);
    const recoverablePrefix = prefixAgeMs > continuationPrefixTtlMs ? '' : savedPrefix;
    const vadHadSpeech = Boolean(device.vad?.hasSpeech?.()), wasAsrDeferred = Boolean(device.asrDeferred), idleFramesSinceNoSpeech = Number(device.idleFramesSinceNoSpeech || 0);
    device.asrDeferred = false; device.idleFramesSinceNoSpeech = 0;

    if (!device.listening && device.audioChunks.length === 0 && !inlineText && !recoverablePrefix) {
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

    const rawChunks = attempt ? [] : device.audioChunks;
    const capture = verified ? verified.capture : attempt ? null : getTurnCapture?.(device, rawChunks, Boolean(asrSession));
    device.asrDebugTurn = null;
    device.audioChunks = [];
    device.audioBytes = 0;
    const resumeInCurrentMode = () => {
      if (listenMode?.getState?.(device.id)?.mode === 'passive') {
        resumeAutoListening(device, { feedbackState: 'passive' });
      } else {
        resumeAutoListening(device);
      }
    };

    if (vadReason === 'no_speech' && !inlineText && !savedPrefix) {
      asrSession?.abort?.();
      recovery?.onNoSpeech(device);
      if (isContinuousListen(device.mode) && !explicitStop && device.conn.readyState === 'open') {
        resumeInCurrentMode();
        return;
      }
      if (device.conn.readyState === 'open') hardwareCtrl.setFeedbackState(device, 'idle');
      releaseDialogFocus(device, 'no_speech');
      schedulePostTurn('no_speech');
      return;
    }

    const pending = !attempt && recovery?.beginIncoming(device);
    let pendingRecovery = attempt?.trace;
    let entryListenState = listenMode?.getState?.(device.id)?.mode || 'ambient';
    acquireDialogFocus?.(device);
    device.activeTurnAbort?.abort(new Error('Superseded by new turn'));
    const abortController = new AbortController();
    device.activeTurnAbort = abortController;
    device.activeTurnSessionId = '';
    device.activeTurnId = '';
    hardwareCtrl.setFeedbackState(device, 'thinking', { emitEmotion: !getPendingBirthdayBlow(device) });

    const turnStartedAt = Date.now();
    const frameMs = Math.max(10, Number(device?.audioFrameDurationMs) || 60);
    const priorAudioMs = Math.max(Number(msg?.vadMeta?.speechDurationMs) || 0, rawChunks.length * frameMs);
    const peakRmsDb = rmsToDbfs(lastDiagnostics?.peakVadRms > 1 ? lastDiagnostics.peakVadRms / 32768 : lastDiagnostics?.peakVadRms);
    const vadMethod = device.lastVadMethod ?? lastDiagnostics.lastVadMethod ?? '';
    const trace = createAsrDecisionTrace({ capture, rawChunks, device, turnStartedAt, vadMethod, vadReason, peakRmsDb, priorAudioMs,
      playbackSuppressedFrames: device.playbackSuppressedFrames || 0, speakerProfiles, listenMode, entryListenState, turnTrace, doaTelemetry, speakerGaze, hardwareCtrl, telemetry, logger, audioDiagSampler, audioCodec, audioFrontend });
    device.playbackSuppressedFrames = 0;
    const livenessProbePromise = startInactivityProbe({ device, vadReason, timeoutMs: inactivityProbeTimeoutMs,
      attempts: inactivityProbeAttempts, signal: abortController.signal, logger });
    let sttMs = 0, wavLen = 0, uplinkWav = null, ensureUplinkWav = null, speakerMatch = null, asrTurnSummary = null, audioMetrics = null;
    let currentTurnSessionId = '', currentTurnHostId = '', currentTurnId = '', turnBackgrounded = false;
    const agentTrace = { dispatched: true, reply: '', spoken: '', spokenChunks: recovery?.enabled ? [] : null, toolCalls: 0 };
    let capturePending;
    let resolvedTranscript = '', transcript = inlineText, asrFinal = '';
    const logTrace = (decision, decisionReason, agent) => trace({
      transcript, asrFinal, summary: asrTurnSummary, sttMs, speakerMatch, savedPrefix,
      pendingRecovery: pendingRecovery || recovery?.finishIncoming(device, pending, decision),
      turnId: currentTurnId, sessionId: currentTurnSessionId, decision, decisionReason, agent, abortReason: abortController.signal.reason,
    });
    const logAbort = ({ dispatched, reply, spoken, toolCalls } = agentTrace) =>
      logTrace('aborted', abortController.signal.reason?.code, currentTurnId ? { dispatched, reply, spoken, toolCalls } : undefined);
    let toolStarted = false;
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
    const canWatch = isContinuousListen(device.mode)
      && getDevicePipelineMode(device) === 'agent'
      && !werewolf.isActive()
      && typeof startContinuationWatch === 'function'
      && typeof resumeContinuationListening === 'function';
    const canWatchContinuation = canWatch && (vadReason === 'silence' || vadReason === 'inactivity');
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
    const armWatch = (allowMerge) => {
      turnWatch = startContinuationWatch(device, {
        allowListenStart: explicitStop,
        suppressInput: () => !device.voiceBargeIn && cueHandle?.playing?.(),
        onContinued: (carriedChunks, mergeLimitReached) => {
          if (abortController.signal.aborted || device.activeTurnAbort !== abortController) return;
          const merge = !attempt && allowMerge && !toolStarted && !mergeLimitReached && !isCompleteLongRequest(resolvedTranscript)
            && Date.now() - turnEntryAt <= mergeWindowMs;
          if (!merge && resolvedTranscript && (attempt || Date.now() - turnEntryAt > mergeWindowMs)
              && bargeInGate?.start(device, carriedChunks, { rearm: () => armWatch(false) })) return;
          const reason = merge ? 'continuation_merge' : 'thinking_barge_in';
          const livePartial = String(device.lastPartialTranscript || '').trim();
          const hasSegmentPartial = Boolean(livePartial && livePartial !== savedPrefix);
          const preSttFallback = hasSegmentPartial
            ? (savedPrefix && !livePartial.startsWith(savedPrefix) ? joinContinuationTranscript(savedPrefix, livePartial) : livePartial)
            : '';
          if (merge && !resolvedTranscript && typeof computePreSttMergePlan === 'function') {
            const plan = computePreSttMergePlan(device, {
              rawPrefixChunks: rawChunks,
              carriedChunks,
              fallbackPrefixText: preSttFallback,
            });
            if (!plan.canProceed) {
              logger?.info?.('[stackchan-gateway] Skipping pre-STT continuation merge: audio budget exceeded with no partial fallback');
              armWatch(false);
              return;
            }
          }
          if (merge) {
            telemetry.continuations = (telemetry.continuations || 0) + 1;
            lastDiagnostics.lastContinuationAt = new Date().toISOString();
          } else {
            lastDiagnostics.lastAbortReason = reason;
            lastDiagnostics.lastAbortAt = new Date().toISOString();
          }
          logger?.info?.(`[stackchan-gateway] pre-TTS ${reason} (sttDone=${Boolean(resolvedTranscript)}, carriedFrames=${carriedChunks.length})`);
          const sessionToStop = device.activeTurnSessionId || currentTurnSessionId || '';
          const turnIdToStop = device.activeTurnId || currentTurnId || '';
          const activeCue = cueHandle;
          cueHandle = null;
          activeCue?.cancel?.();
          thinkingProgress?.stop?.();
          thinkingProgress = null;
          device.activeTurnAbort = null;
          device.activeTurnSessionId = ''; device.activeTurnId = '';
          abortController.abort(Object.assign(new Error(reason), { code: reason }));
          effectiveAsrSession?.abort?.();
          if (turnIdToStop) {
            void stopVoiceTurn(sessionToStop, turnIdToStop, reason);
            logTrace('aborted', reason);
          }
          if (!merge) {
            device.suppressAutoListenUntil = 0;
            resetContinuationState?.(device);
            resumeAutoListening(device, { carriedChunks });
          } else if (resolvedTranscript) {
            resumeContinuationListening(device, {
              carriedChunks,
              prefixText: resolvedTranscript, prefixDispatched: Boolean(turnIdToStop),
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
    };
    if (canWatchContinuation) armWatch(true);
    try {
      let sttResult = null;
      let skipIdleDeferredStt = false;
      if (wasAsrDeferred && !effectiveAsrSession && !transcript && !(vadReason === 'no_speech' && savedPrefix) && rawChunks.length > 0) {
        if (!vadHadSpeech && idleFramesSinceNoSpeech === 0) {
          skipIdleDeferredStt = true;
        } else if (typeof createDeferredAsrSession === 'function') {
          effectiveAsrSession = createDeferredAsrSession(device, rawChunks, capture);
        }
      }
      if (verified || (!transcript && !skipIdleDeferredStt && !(vadReason === 'no_speech' && savedPrefix) && rawChunks.length > 0 && (speechProvider?.configured || effectiveAsrSession))) {
        const sttOut = verified?.result ?? await runUtteranceStt({ device, rawChunks, asrSession: effectiveAsrSession, capture, abortController, turnStartedAt, vadMethod, priorAudioMs, livenessProbePromise });
        if (sttOut.aborted || abortController.signal.aborted) return;
        if (sttOut.failed) { asrTurnSummary = sttOut.asrTurnSummary; logTrace('asr_error', 'asr_error'); return; }
        ({ transcript, sttResult, sttMs, wavLen, uplinkWav, ensureUplinkWav, speakerMatch, asrTurnSummary, audioMetrics } = sttOut);
        asrFinal = transcript;
      } else {
        effectiveAsrSession?.abort?.();
      }
      if (abortController.signal.aborted) return;

      const effectivePipelineMode = getDevicePipelineMode(device), companionActive = gameCompanion?.isActive(device);
      const diagnosticMode = effectivePipelineMode === 'stt_only' || effectivePipelineMode === 'echo';
      const parseCommand = (reboot) => parseTurnCommand(device, transcript, reboot);
      const isNoiseOrEmpty = !transcript || ((!inlineText || savedPrefix) && isLikelyBackgroundNoiseTranscript(transcript));
      const input = resolveContinuationInput({ transcript, savedPrefix, recoverablePrefix, isNoiseOrEmpty, overdue: prefixAgeMs > mergeWindowMs, parseCommand });
      ({ transcript, savedPrefix } = input);
      // Only defer the probe for ordinary agent input. Never execute commands on a half-open socket.
      const probeBeforeDispatch = livenessProbePromise && recovery?.enabled && !pending && !diagnosticMode && !isNoiseOrEmpty
        && !werewolf.isActive() && !device.pendingReboot && !parseCommand(false).matched;
      if (livenessProbePromise && !probeBeforeDispatch && (!await livenessProbePromise || abortController.signal.aborted || device.conn.readyState !== 'open')) {
        resetIfOwner(); return;
      }
      if (input.recovered) {
        // The false onset cannot identify, reformat or veto an already dispatched request.
        sttResult = null;
        if (prefixDispatched || !speakerMatch?.shouldDrop) speakerMatch = null;
        if (prefixDispatched && entryListenState !== 'passive') entryListenState = 'active';
        disarmOwnWatch();
      } else if (!transcript) {
        device.conn.sendJson(buildSttMessage('')); disarmOwnWatch();
        logTrace('empty_asr', rawSavedPrefix ? 'stale_continuation_prefix' : (asrTurnSummary?.reason || 'empty_transcript'));
        if (isContinuousListen(device.mode) && !explicitStop && device.conn.readyState === 'open') { resumeInCurrentMode(); return; }
        hardwareCtrl.setFeedbackState(device, 'idle'); return;
      } else if (isNoiseOrEmpty) {
        device.pendingReboot = null;
        device.conn.sendJson(buildSttMessage(transcript)); disarmOwnWatch();
        telemetry.noiseFiltered = (telemetry.noiseFiltered || 0) + 1;
        lastDiagnostics.lastNoiseDroppedText = transcript.slice(0, 40);
        lastDiagnostics.lastNoiseDroppedAt = new Date().toISOString();
        recordFiltered?.({ at: lastDiagnostics.lastNoiseDroppedAt, kind: 'noise_filter', speakerName: '', score: null, minScore: null, reason: 'background_noise', transcriptPreview: String(transcript || '').slice(0, 60) });
        logTrace('noise_filtered', 'background_noise');
        logger?.info?.(`[stackchan-gateway] Filtered ASR noise transcript: "${transcript.slice(0, 40)}"`);
        if (isContinuousListen(device.mode) && !explicitStop && device.conn.readyState === 'open') { resumeInCurrentMode(); return; }
        hardwareCtrl.setFeedbackState(device, 'idle'); return;
      }

      resolvedTranscript = transcript;
      if (abortController.signal.aborted) return;
      device.conn.sendJson(buildSttMessage(transcript));

      const layer1Cmd = attempt ? { matched: false } : !diagnosticMode ? resolveRebootConfirmation(device, parseCommand)
        : (companionActive ? parseCommand(false) : { matched: false });
      const gameCompanionStop = companionActive && layer1Cmd.command === 'game_companion' && layer1Cmd.action === 'stop';
      if (diagnosticMode) device.pendingReboot = null;
      if (effectivePipelineMode === 'stt_only' && !gameCompanionStop) {
        logTrace('stt_only');
        resetIfOwner();
        hardwareCtrl.setFeedbackState(device, 'idle');
        return;
      }
      if (effectivePipelineMode === 'echo' && !gameCompanionStop) {
        resetIfOwner();
        const echoText = `听到你说：${transcript}`;
        if (!device.pipelineModeOverride) {
          clearStaleWerewolfUi();
          stage.updateSubtitle({ author: 'StackChan (Echo)', text: echoText, emotion: 'happy', session: sessionRouter.getActiveSession() });
        }
        await speakToDevice(device, echoText, { emotion: 'happy', signal: abortController.signal });
        logTrace('echo');
        return;
      }

      const rejection = evaluatePreemptingCommandGate(layer1Cmd, { transcript, audio: audioMetrics, speakerProfiles, speakerMatch, speakerCount: sttResult?.speakerCount });
      if (rejection) return finishRejectedCommand(rejection, {
        device, entryListenState, logTrace, resetIfOwner, resumeAutoListening, hardwareCtrl,
      });
      if (device.pendingPowerOff && !(layer1Cmd.matched && layer1Cmd.type === 'power' && (layer1Cmd.action === 'power_off_confirm' || layer1Cmd.action === 'power_off_cancel'))) {
        device.pendingPowerOff = null;
      }
      const applySilentVisualCue = (kind, { isPassive = false, reason = '', silentReason = '' } = {}) => {
        const listenState = listenMode?.getState?.(device.id);
        const curMode = listenState?.mode || 'ambient';
        const standby = listenState?.standby || listenState?.passiveReason === 'voice_standby';
        const passiveActive = isPassive || kind === 'passive_skip' || curMode === 'passive';
        const fbState = passiveActive ? 'passive' : 'silent';
        const summary = formatSilentStatusSummary({
          kind, reason, silentReason, listenState: curMode,
          speakerName: speakerMatch?.speakerName || '',
          speakerScore: Number.isFinite(speakerMatch?.score) ? speakerMatch.score : null,
          isPassive: passiveActive, standby,
        });
        // A device-supplied final transcript is a completed capture, not a request to stop standby.
        if (isContinuousListen(device.mode) && (!explicitStop || (standby && inlineText)) && device.conn.readyState === 'open') {
          resumeAutoListening(device, { feedbackState: fbState });
        } else {
          hardwareCtrl.setFeedbackState(device, passiveActive ? 'passive' : 'idle');
        }
        hardwareCtrl.showScreenBubble?.(device, summary.bubble);
        stage?.updateSubtitle?.({ author: standby ? 'StackChan (待机)' : 'StackChan (旁听)', text: summary.detail, emotion: 'neutral', session: sessionRouter.getActiveSession() });
        return summary;
      };
      const finishFiltered = (kind, traceDecision, reason, sp = {}) => {
        recordFiltered?.({ at: new Date().toISOString(), kind, speakerName: sp.name ?? (speakerMatch?.speakerName || ''), score: sp.score ?? (Number.isFinite(speakerMatch?.score) ? speakerMatch.score : null), minScore: sp.minScore ?? null, reason, transcriptPreview: String(transcript || '').slice(0, 60) });
        logTrace(traceDecision, reason);
        resetIfOwner();
        applySilentVisualCue(kind, { reason });
      };
      const privacyStop = gameCompanionStop || (layer1Cmd.command === 'vision_watch' && ['pause', 'stop'].includes(layer1Cmd.action));
      if (speakerMatch?.shouldDrop && !privacyStop && layer1Cmd.type !== 'voiceprint' && !isActionableRebootVoiceCommand(layer1Cmd)) {
        finishFiltered('voiceprint_drop', 'voiceprint_dropped', speakerMatch.reason || 'unmatched_speaker', { minScore: Number.isFinite(speakerMatch.minScore) ? speakerMatch.minScore : null });
        return;
      }

      const isPreemptingLayer1 = isPreemptingCommand(layer1Cmd);
      if (werewolf.isActive() && !isPreemptingLayer1 && (werewolf.getState().isHumanTurn || /^(?:请|帮我)?(?:退出|结束|停止|关闭|不玩|别玩)\s*(?:狼人杀|游戏|播报)/i.test(transcript))) {
        clearBirthdayMode(device);
        clearPendingFoodChoice(device);
        clearPendingPlaceChoice(device);
        device.pendingPowerOff = null; resetIfOwner();
        const wwRes = await werewolf.handleVoiceInput(transcript);
        logTrace('werewolf_turn', 'werewolf_active');
        if (wwRes?.unbound) clearWerewolfUi();
        return;
      }

      const recall = pending && isPendingRecallAlias(transcript, layer1Cmd, musicActive());
      if (layer1Cmd.matched && !recall) {
        if (pending) pendingRecovery = recovery.resolveIncomingAgainstPending({ deviceId: device.id,
          sessionId: sessionRouter.getActiveSession()?.sessionId, command: layer1Cmd.command || layer1Cmd.type, transcript }).trace;
        if (entryListenState === 'passive' && layer1Cmd.command !== 'listen_mode') {
          if (layer1Cmd.command === 'new_phase') listenMode.enterActive(device.id, 'new_phase');
          else if (isExplicitWakeOrDirectCall(transcript)) listenMode.enterActive(device.id, 'wake_word');
        }
        if (layer1Cmd.command !== 'birthday') clearBirthdayMode(device);
        clearPendingFoodChoice(device);
        clearPendingPlaceChoice(device);
        resetIfOwner();
        ambientGate?.clearPendingDefer?.(device.id);
        if (layer1Cmd.type === 'power' && layer1Cmd.action === 'sleep') abortDeviceAsr(device);
        if (layer1Cmd.type === 'voiceprint' && layer1Cmd.action === 'enroll' && (!uplinkWav || uplinkWav.length === 0) && typeof ensureUplinkWav === 'function') {
          const built = await ensureUplinkWav().catch(() => null);
          if (built?.wav?.length) uplinkWav = built.wav;
        }
        const execRes = await executeLayer1VoiceCommand(layer1Cmd, {
          device, signal: abortController.signal, stage, werewolf, unbindWerewolf, homework, musicOutput, homeAssistant, visionWatch, gameCompanion, audioFocus, sessionRouter, hubClient, speakerGaze, speakerProfiles, listenMode, ambientGate, hardwareCtrl, requestDeviceReboot, resumeAutoListening, timezone, sleepDelayMs, lastUplinkWav: uplinkWav,
          speakerMatch: speakerMatch?.multiSpeaker ? null : speakerMatch,
          getSpeechProvider, getSpeechVoice, setSpeechProvider, getSpeedPreset, setSpeedPreset, getVolume, setVolume, speakToDevice, buildEmotionMessage,
          setIdle: () => hardwareCtrl.setFeedbackState(device, 'idle'), logger,
        });
        if (execRes) { logTrace('layer1_cmd', layer1Cmd.command === 'listen_mode' ? layer1Cmd.action : (layer1Cmd.command || layer1Cmd.type || 'matched')); return; }
      }

      if (listenMode?.shouldSkipAgentInPassive?.(device.id, transcript)) {
        ambientGate?.recordAmbientContext?.(device.id, { transcript, reason: 'passive_listen_mode', category: 'passive', speaker: speakerMatch?.speakerName || '' });
        finishFiltered('passive_skip', 'passive_skip', 'passive_listen_mode');
        return;
      }

      const userTranscript = transcript;
      const wokeFromPassive = entryListenState === 'passive' && isExplicitWakeOrDirectCall(transcript);
      if (wokeFromPassive) entryListenState = 'active';
      if (!attempt && ambientGate && isContinuousListen(device.mode)) {
        const gateRes = ambientGate.evaluate({
          deviceId: device.id, transcript, listenState: entryListenState, speaker: speakerMatch?.speakerName || '',
          rawRmsDb: asrTurnSummary?.rawRmsDb ?? asrTurnSummary?.preDenoiseRmsDb ?? null,
          speakerMatched: Boolean(speakerMatch?.matched), speakerScore: speakerMatch?.score ?? null,
        });
        if (gateRes.action === 'DROP' || gateRes.action === 'DEFER') {
          const kind = gateRes.action === 'DEFER' ? 'ambient_defer' : 'ambient_drop';
          finishFiltered(kind, kind, gateRes.reason);
          return;
        }
        if (gateRes.effectiveTranscript && gateRes.effectiveTranscript !== transcript) {
          hasEarlierAudio = true;
          transcript = gateRes.effectiveTranscript;
          resolvedTranscript = transcript;
        }
      }

      clearPendingFoodChoice(device);
      clearPendingPlaceChoice(device);
      clearBirthdayMode(device);
      const pendingSpeaker = { speakerName: speakerMatch?.speakerName, speakerMatched: speakerMatch?.matched && !speakerMatch.sticky,
        multiSpeaker: hasEarlierAudio || speakerMatch?.multiSpeaker || sttResult?.speakerCount > 1 };
      if (pending) {
        const incoming = recovery.resolveIncomingAgainstPending({ deviceId: device.id, sessionId: sessionRouter.getActiveSession()?.sessionId,
          transcript, ...pendingSpeaker, awaitAgent: true });
        pendingRecovery = incoming.trace;
        if (incoming.pending) attempt = incoming;
      }
      if (attempt) {
        const p = attempt.pending;
        currentTurnSessionId = p.sessionId;
        transcript = resolvedTranscript = attempt.transcript || p.transcript;
        hasEarlierAudio = true;
        speakerMatch = { matched: p.speakerMatched, speakerName: p.speakerName };
        sttResult = null;
        if (p.hadPartialReply) agentTrace.filterReplay = (reply) => unspokenText(reply, p);
      }
      // Save before a replacement hello; only an in-flight sendTurn defers tracing until its ID is known.
      const gatedSessionId = recovery?.enabled && sessionRouter.getActiveSession()?.sessionId;
      capturePending = () => {
        const reason = abortController.signal.reason;
        pendingRecovery = recovery.savePending({ device, previous: attempt?.pending, provisional: pending,
          deviceId: device.id, sessionId: currentTurnSessionId || gatedSessionId,
          turnId: currentTurnId, transcript, gatesPassed: true, ...pendingSpeaker, completed: agentTrace.completed,
          abortReason: reason?.code, disconnect: reason?.disconnect, spokenChunks: agentTrace.spokenChunks,
          replyText: agentTrace.reply, replyReady: agentTrace.replyReady === true }) ?? pendingRecovery;
        if (!pendingRecovery || (currentTurnSessionId && !currentTurnId && !attempt)) return;
        currentTurnSessionId ||= gatedSessionId;
        logAbort();
      };
      if (recovery?.enabled) abortController.signal.addEventListener('abort', capturePending, { once: true });
      if (attempt?.pending.remainingReplyText && attempt.action !== 'merge') {
        disarmOwnWatch();
        await speakPendingRemainder(device, attempt.pending.remainingReplyText, { speakToDevice, signal: abortController.signal, listenMode, logTrace, agentTrace });
        return;
      }
      if (probeBeforeDispatch && (!await livenessProbePromise || abortController.signal.aborted || device.conn.readyState !== 'open')) {
        resetIfOwner(); return;
      }
      const resolved = attempt ? { ok: true, sessionId: currentTurnSessionId } : await resolveTargetSession();
      if (abortController.signal.aborted) return;
      if (!resolved.ok) {
        abortController.signal.removeEventListener('abort', capturePending);
        resetIfOwner();
        await speakToDevice(device, '请先绑定目标会话或算力节点', { emotion: 'neutral', signal: abortController.signal });
        logTrace('no_target');
        return;
      }

      clearStaleWerewolfUi();
      hardwareCtrl.setFeedbackState(device, 'thinking');
      const keyframes = attempt ? [] : visionBuffer.sampleFrames({ maxFrames: maxKeyframesPerTurn });
      const cb = typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null;
      const unsafeAudio = Boolean(attempt || hasEarlierAudio || pendingSpeaker.multiSpeaker || sttResult?.multiSpeaker || sttResult?.mixedSpeakers || sttResult?.backgroundNoise || sttResult?.isAmbient || (isContinuousListen(device.mode) && entryListenState !== 'active'));
      const turnExec = resolveTurnExecutionOptions({ computeBinding: cb, transcript: userTranscript, deepModel, unsafeAudio });
      const agentDispatchAt = Date.now();
      if (canWatch && !turnWatch?.active) armWatch(false);
      thinkingProgress = createThinkingProgressTracker({
        device, hardwareCtrl, stage, sessionRouter, startedAt: agentDispatchAt, logger,
        slowProgressCueMs: thinkingCue?.slowProgressCueMs, shouldSuppressHardware: () => Boolean(cueHandle?.playing?.()),
      });
      thinkingProgress.start();
      currentTurnSessionId = resolved.sessionId || '';
      currentTurnHostId = cb?.hostId || '';
      if (resolved.sessionId && typeof hubClient?.prewarmPubSub === 'function') {
        void hubClient.prewarmPubSub(resolved.sessionId).catch(() => {});
      }
      cueHandle = thinkingCue?.startTurnCue?.({
        device, signal: abortController.signal, volume: hardwareCtrl.getVolume(),
        isDeepOrTool: turnExec.effectivePreset === 'deep' || turnExec.toolEscaped,
        allowPlayback: !canWatchContinuation || (device.voiceBargeIn && device.mode === 'realtime'),
      }) || null;
      const hwPromptHint = homework?.isActive?.() ? (homework.getPromptHint?.() || '') : '';
      if (homework?.isActive?.()) homework.recordQuestion?.(transcript);
      const combinedPresetHint = [turnExec.promptHint, hwPromptHint, getRiddlePromptHint(device.id)].filter(Boolean).join('\n');
      const useCompactPrompt = (sessionPromptTurns.get(resolved.sessionId) || 0) % FULL_VOICE_PROMPT_EVERY_N_TURNS !== 0;
      const dispatched = await dispatchTurnWithPhaseFollow({
        sessionId: resolved.sessionId, followPhase: !attempt,
        keyframes,
        turnOpts: {
          rawUserUtterance: userTranscript, adaptiveEscalation: turnExec.adaptiveEscalation,
          voiceprintAttestation: buildVoiceprintAttestation(speakerMatch, { hasEarlierAudio, speakerCount: sttResult?.speakerCount }),
          prompt: buildVoiceTurnPrompt(transcript, {
            enabled: voicePromptHint, speakerCount: sttResult?.speakerCount || 0, formattedText: sttResult?.formattedText || '',
            speakerMatch, hasEarlierAudio, presetHint: combinedPresetHint, compact: useCompactPrompt,
            capabilityHint: buildGatewayCapabilityHint({ smartHomeEnabled: Boolean(homeAssistant?.isEnabled?.()), neteaseEnabled: Boolean(neteaseMusic?.isEnabled?.()), neteaseLoggedIn: Boolean(neteaseMusic?.getAuthStatus?.()?.loggedIn) }),
            readonlyFrontDesk: true, ambientSilent: true, listenState: entryListenState, peakRmsDb,
          }),
          executionMode: turnExec.executionMode,
          ...(turnExec.disableSkills ? { disableSkills: true } : {}),
          ...(turnExec.model ? { model: turnExec.model } : {}),
          ...(turnExec.reasoningEffort ? { reasoningEffort: turnExec.reasoningEffort } : {}),
          ...(cb?.contextTier ? { contextTier: cb.contextTier } : {}),
        },
        hubClient, sessionRouter, device, signal: abortController.signal,
      });
      if (!dispatched) return;
      if (dispatched.escalationMeta) cueHandle?.setDeepThinking?.(dispatched.escalationMeta.triggered || turnExec.toolEscaped);
      currentTurnSessionId = dispatched.sessionId || currentTurnSessionId;
      currentTurnId = dispatched.turnId || '';
      if (abortController.signal.aborted) {
        void stopVoiceTurn(currentTurnSessionId, currentTurnId, abortController.signal.reason?.code || 'voice_barge_in');
        return;
      }
      device.activeTurnId = currentTurnId;
      const { reply, completed, silent = false, enterPassive: passiveTag, silentReason = '', spokenText = '', metrics: turnMetrics } = await runStreamingTurnReply({
        hubClient, sessionId: dispatched.sessionId, turnId: dispatched.turnId, device, signal: abortController.signal,
        stage, sessionRouter, speakToDevice, speechProvider, audioCodec, volume: hardwareCtrl.getVolume(),
        downlinkPacing, downlinkPrebufferFrames, hardwareCtrl, lastDiagnostics, telemetry, agentTrace,
        onBeforeFirstSpeech: async () => { await stopActiveCue(); },
        onFirstReplyDelta: thinkingCue?.toolWaitCueMs ? () => cueHandle?.cancel() : undefined,
        onToolEvent: (ev) => { toolStarted = true; cueHandle?.triggerToolCue?.(ev); thinkingProgress?.onToolEvent?.(ev); },
        ...backgroundTurnOptions({ backgroundTurnWatcher, voiceBgHandoffMs, transcript, device, disarmOwnWatch,
          onTracked: () => { pendingRecovery ??= recovery?.finishIncoming(device, pending, 'backgrounded'); } }),
        logger, agentDispatchAt,
      });
      abortController.signal.removeEventListener('abort', capturePending);
      if (abortController.signal.aborted) return;
      if (turnMetrics?.toolBreakdown?.some?.((t) => (t?.tool || t?.name) === 'start_background_research')) backgroundTurnWatcher?.watchBackgroundResearch?.({ deviceId: device.id, sessionId: dispatched.sessionId || resolved.sessionId, sinceMs: turnStartedAt });
      const enterPassive = passiveTag && isUserRequestingPassive(userTranscript);
      const ignored = passiveTag && !enterPassive; turnBackgrounded = Boolean(turnMetrics?.backgrounded);
      if (enterPassive) listenMode?.enterPassive?.(device.id, 'agent_directive');
      else if ((completed || turnBackgrounded) && (!silent || ignored)) listenMode?.markReplied?.(device.id);
      const runAutoRollover = () => (!abortController.signal.aborted && reply?.rolloverRecommendation?.recommended
        ? maybeAutoRolloverAfterTurn({ sessionId: dispatched.sessionId, rolloverRecommendation: reply.rolloverRecommendation, sessionRouter, hubClient, logger, signal: abortController.signal })
        : null);
      if (silent) {
        if (!passiveTag && !wokeFromPassive && listenMode?.getState?.(device.id)?.mode === 'active') listenMode?.exitActive?.(device.id);
        const baseSilentReason = ignored ? 'passive_directive_ignored' : enterPassive ? 'agent_passive_silent' : 'agent_silent_tag';
        const detailedReason = silentReason && !ignored ? `${baseSilentReason}: ${silentReason}` : baseSilentReason;
        ambientGate?.recordAgentSilent?.(device.id, { transcript, reason: detailedReason, speaker: speakerMatch?.speakerName || '' });
        resetIfOwner();
        await stopActiveCue();
        recordFiltered?.({ at: new Date().toISOString(), kind: 'agent_silent', speakerName: speakerMatch?.speakerName || '', score: Number.isFinite(speakerMatch?.score) ? speakerMatch.score : null, minScore: null, reason: detailedReason, transcriptPreview: String(transcript || '').slice(0, 60) });
        logTrace('silent', detailedReason, { dispatched: true, reply: reply?.content || '', spoken: '', toolCalls: turnMetrics?.toolCalls ?? 0 });
        recordSessionPromptTurn(dispatched.sessionId || resolved.sessionId);
        applySilentVisualCue('agent_silent', { isPassive: enterPassive, reason: baseSilentReason, silentReason });
        if (!recovery?.isQueued?.(pending)) await runAutoRollover();
        return;
      }
      const replyReason = ignored ? 'passive_directive_ignored' : enterPassive ? 'passive_ack' : 'ok';
      logTrace(completed ? 'replied' : turnMetrics?.backgrounded ? 'backgrounded' : 'agent_incomplete', completed ? replyReason : (reply?.status || 'incomplete'), { dispatched: true, reply: reply?.content || '', spoken: spokenText || reply?.content || '', toolCalls: turnMetrics?.toolCalls ?? 0 });
      recordAgentTurnTelemetry(telemetry, recordGatewayE2eTurn, e2eTelemetry, {
        turnStartedAt, sttMs, wavLen, transcript, sttResult, asrTurnSummary, lastDiagnostics,
        computeBinding: cb, speedPreset: turnExec.effectivePreset || cb?.speedPreset || '', escalationMeta: dispatched.escalationMeta,
        executionMode: turnExec.executionMode, reasoningEffort: dispatched.escalationMeta?.toEffort || turnExec.reasoningEffort,
        speechProvider, reply, completed, turnMetrics, logger,
      });
      if (!completed) return;
      const cachedReply = String(spokenText || reply?.content || '').trim();
      if (cachedReply) device.lastAssistantReply = cachedReply;
      recordSessionPromptTurn(dispatched.sessionId || resolved.sessionId);
      lastDiagnostics.lastTurnError = null;
      syncDiagnosticsLastError(lastDiagnostics);
      await runAutoRollover();
    } catch (err) {
      if (capturePending) abortController.signal.removeEventListener('abort', capturePending);
      await stopActiveCue();
      if (attempt && !abortController.signal.aborted && err?.code === 'DIRECT_PHASE_ARCHIVED') {
        pendingRecovery = { ...attempt.trace, action: 'expired', reason: 'pending_session_changed' };
        logTrace('pending_recovery', pendingRecovery.reason); return;
      }
      if (!abortController.signal.aborted) {
        await reportTurnError({ err, device, sessionId: currentTurnSessionId, hostId: currentTurnHostId,
          sessionRouter, stage, lastDiagnostics, logger, networkAlert, speakToDevice });
        logTrace('turn_error', 'turn_error');
      }
    } finally {
      if (asrTurnSummary || (capture && effectiveAsrSession) || abortController.signal.aborted) logAbort();
      await stopActiveCue();
      disarmOwnWatch();
      if (device.activeTurnAbort === abortController) {
        resetContinuationState?.(device);
        hardwareCtrl.stopPulse(device);
        device.activeTurnAbort = null; device.activeTurnSessionId = ''; device.activeTurnId = '';
        device.suppressAutoListenUntil = 0;
        if (!device.listening) {
          releaseDialogFocus(device, 'turn_end');
          schedulePostTurn('post_turn');
          if ((device.mode === 'realtime' || (device.mode === 'auto' && (device.voiceBargeIn || turnBackgrounded))) && !deferPlaybackListening(device)) resumeInCurrentMode();
        }
        device.onDisplayAvailable?.();
      }
    }
  };
}
