import { STACKCHAN_MSG, encodeStackChanFrame, buildTtsState, buildEmotionMessage } from './protocol.mjs';
import {
  extractSpokenSentences, DETAIL_HINT, DEFAULT_SPOKEN_MAX_CHARS, DEFAULT_SPOKEN_MAX_SENTENCES,
  VOICE_TURN_PROMPT_PREFIX, VOICE_TURN_PROMPT_COMPACT_PREFIX, isRealToolExecutionEvent,
  buildGatewayCapabilityHint, buildVoiceTurnPrompt, splitCompletedStreamingSentences, stripAlreadySpokenPrefix, computeStreamingFinalTail,
} from './spokenFilter.mjs';
import { isPotentialControlPrefix, parseAgentReplyDirective } from './turnTrace.mjs';
import { BACKGROUND_HANDOFF_PHRASE } from './backgroundTurnWatcher.mjs';
import { createDownlinkPacer, prepareDownlinkPackets, sendDownlinkAudio, DEFAULT_TTS_START_AUDIO_DELAY_MS, waitForTtsStartSettle } from './audioCodec.mjs';
import { canUseDirectStreamingTts, streamDirectTtsToDevice, canUseBidirectionalTts, createBidirectionalTtsDownlinkSession } from './streamingTtsPipe.mjs';
import { classifySpeechError, syncDiagnosticsLastError, buildTtsSynthOpts } from './speechErrors.mjs';
import { createPlaybackPauseTracker, mergePlaybackPauseMetrics, PREFETCH_AHEAD, startSentencePreparation } from './playbackPause.mjs';
import { buildAgentTimingMetrics, waitForVoiceTurnReply } from './streamingTurnWait.mjs';
import { cancelPhotoPose, hasActivePhotoPose } from './photoPose.mjs';
import { analyzeStumpedReply, holdStumpedReply, speakStumpedReply, stumpedEmotion, stripStumpedMarkers, STUMPED_LINE } from './stumpedReaction.mjs';

export { VOICE_TURN_PROMPT_PREFIX, VOICE_TURN_PROMPT_COMPACT_PREFIX, isRealToolExecutionEvent, buildGatewayCapabilityHint, buildVoiceTurnPrompt, splitCompletedStreamingSentences };

const STREAMING_COALESCE_MIN_CHARS = 24;
const STREAMING_COALESCE_MAX_CHARS = 90;

export function createStreamingSpeaker({
  device, emotion = 'happy', style = '', voice = '', rate = '', speed = null, pitch = '', volume = null,
  signal = null, speechProvider = null, audioCodec = null, downlinkPacing = true, downlinkPrebufferFrames = 5,
  ttsStartAudioDelayMs = downlinkPacing ? DEFAULT_TTS_START_AUDIO_DELAY_MS : 0, leadInSilenceMs = undefined,
  hardwareCtrl = null, lastDiagnostics = null, preservePrimaryError = false, onTtsError = null, agentTrace = null,
  onBeforeFirstSpeech = null, logger = console, maxSentences = DEFAULT_SPOKEN_MAX_SENTENCES, maxChars = DEFAULT_SPOKEN_MAX_CHARS,
} = {}) {
  let activeEpoch = 0, audioEpoch = null, speakerApi = null, epochRawReceived = 0, epochFullText = '';
  // A thinking cue can use its own epoch before the reply acquires playback.
  const isStaleEpoch = () => audioEpoch !== null && Number(device?.audioEpoch || 0) !== audioEpoch;
  let missedPrefix = false, suppressMidTurnStreaming = false, pendingRaw = '', startedTts = false, stoppedTts = false;
  let streamSuppressCount = 0, streamToolSuppressCount = 0, streamSuppressReason = '';
  let firstSpeechHookRan = false, spokenSentences = 0, spokenChars = 0, sentPackets = 0, ttsErrors = 0, finishing = false;
  let firstDeltaAt = null, ttsStartAt = null, firstAudioAt = null, firstSubtitleAt = null, ttsFirstMs = null;
  let streamTruncated = false, detailHintQueued = false, holdStumped = false;
  const enqueuedChunkTexts = [];
  const startSentence = (text) => {
    if (agentTrace) agentTrace.spoken += text;
    if (!canSynth) agentTrace?.spokenChunks?.push(text);
    device.conn.sendJson(buildTtsState('sentence_start', text));
  };
  const queue = [];
  const internalAbort = new AbortController(), settleAbort = new AbortController();
  internalAbort.signal.addEventListener('abort', () => { if (!settleAbort.signal.aborted) settleAbort.abort(internalAbort.signal.reason); }, { once: true });
  const onExternalAbort = () => {
    if (!internalAbort.signal.aborted) internalAbort.abort(signal?.reason || new Error('Aborted'));
    notifyWorker();
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const effectiveSignal = internalAbort.signal;
  const detachExternalAbort = () => {
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  };

  let inFlightCount = 0;
  let activeNeedsPrep = false, ttsPrefetchCount = 0, ttsPrefetchHits = 0;
  let wakeWorker = null;
  let workerPromise = null;

  const canSynth = Boolean(speechProvider?.configured && typeof speechProvider.synthesize === 'function');
  const synthOpts = buildTtsSynthOpts({ style, voice, rate, speed, pitch, speechProvider });
  const pacer = createDownlinkPacer({
    frameDurationMs: device?.audioFrameDurationMs || 60,
    prebufferFrames: downlinkPrebufferFrames,
    pacing: downlinkPacing,
  });
  const pauses = createPlaybackPauseTracker(pacer);
  let bidiChunk = null;
  const getPlaybackMetrics = () => ({
    ...pauses.getMetrics(), firstAudioAt, firstSubtitleAt, ttsPrefetchCount, ttsPrefetchHits,
    ttsMaxGapMs: pacer.getStats().maxGapMs,
  });
  const downlinkOpts = {
    encodeFrame: encodeStackChanFrame,
    opusMsgType: STACKCHAN_MSG.OPUS,
    codec: audioCodec,
    volume,
    pacer,
    drain: false,
    signal: effectiveSignal,
    logger,
    pacing: downlinkPacing,
    prebufferFrames: downlinkPrebufferFrames,
    ...(leadInSilenceMs !== undefined ? { leadInSilenceMs } : {}),
  };
  let enqueuedSentences = 0;
  let coalesceBuf = '';
  let activeStreamAbort = null;
  let bidiSentences = [], bidiSubtitle = '', bidiHandedOff = false, bidiWaitBeforeWorker = null;
  const trackBidi = agentTrace?.spokenChunks;
  const allowDirectStream = canUseDirectStreamingTts({ device, speechProvider, audioCodec });
  const bidi = canSynth && !agentTrace?.filterReplay && canUseBidirectionalTts({ device, speechProvider, audioCodec, voice })
    ? createBidirectionalTtsDownlinkSession({
        ...downlinkOpts, device, synthOpts, speechProvider, audioCodec,
        expectedAudioEpoch: () => audioEpoch,
        onBeforeFirstPacket: async () => {
          if (bidiHandedOff || suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') return false;
          await runBeforeFirstSpeech();
          if (bidiHandedOff || suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') return false;
          ensureTtsStarted();
          if (isStaleEpoch()) return false;
          bidiSubtitle = bidiSentences[trackBidi ? 0 : bidiSentences.length - 1] || '';
          if (bidiSubtitle) startSentence(bidiSubtitle);
          await waitForTtsStartSettle(ttsStartAt, ttsStartAudioDelayMs, settleAbort.signal);
          return !(suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open');
        },
        onChunkStarted: trackBidi ? (index) => {
          const text = bidiSentences[index];
          if (!text) return;
          trackBidi.push(text);
          if (index > 0) {
            device.conn.sendJson(buildTtsState('sentence_end', bidiSubtitle));
            bidiSubtitle = text;
            startSentence(text);
          }
        } : null,
        onFirstPacket: ({ firstPacketMs }) => {
          if (ttsFirstMs === null && typeof firstPacketMs === 'number') ttsFirstMs = firstPacketMs;
          const at = Date.now();
          firstAudioAt ??= at;
          bidiChunk?.firstPacket(at, at - firstPacketMs);
        },
        onFallbackNeeded: () => {
          if (bidiHandedOff || startedTts || suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch()) return;
          if (bidiSentences.length === 0) return;
          handoffBidiPreAudio();
          if (queue.length > 0) {
            startWorkerIfNeeded();
            notifyWorker();
          }
        },
      })
    : null;
  const countAllocatedSentences = () => spokenSentences + queue.length + inFlightCount + bidiSentences.length;

  function recordTtsFailure(err) {
    ttsErrors += 1;
    const ttsProvider = String(
      err?.provider
      || (typeof speechProvider?.getTtsProvider === 'function' ? speechProvider.getTtsProvider() : '')
      || (typeof speechProvider?.getProvider === 'function' ? speechProvider.getProvider() : '')
      || speechProvider?.provider
      || '',
    ).trim();
    const classified = classifySpeechError(err, { stage: 'tts', provider: ttsProvider });
    if (lastDiagnostics) {
      lastDiagnostics.lastTtsError = classified;
      if (!preservePrimaryError) lastDiagnostics.lastError = classified.summary;
    }
    try { onTtsError?.(classified, err); } catch { /* ignore */ }
    logger.warn?.(`[stackchan-gateway] Streaming TTS synthesis failed (${classified.summary}): ${err?.message || err}`);
  }

  function prepareSentence(sentence) {
    if (!canSynth || suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') {
      return Promise.resolve({ audio: null, preparedPackets: null, synthMs: null });
    }
    return (async () => {
      const synthStart = Date.now();
      try {
        const synth = await speechProvider.synthesize(sentence, synthOpts);
        const synthMs = Math.max(0, Date.now() - synthStart);
        if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open' || !synth?.audio?.length) {
          return { audio: null, preparedPackets: null, synthMs };
        }
        const preparedPackets = await prepareDownlinkPackets(device, synth.audio, { codec: audioCodec, volume, logger });
        return { audio: synth.audio, preparedPackets, synthMs };
      } catch (err) {
        return { audio: null, preparedPackets: null, synthMs: Math.max(0, Date.now() - synthStart), error: err };
      }
    })();
  }

  function fillPrefetchWindow() {
    if (!canSynth || suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') return;
    const limit = PREFETCH_AHEAD - Number(activeNeedsPrep);
    for (let i = 0; i < Math.min(queue.length, limit); i += 1) {
      const item = queue[i];
      if (item.streamDirect || item.prep) continue;
      item.prefetched = inFlightCount > 0 || i > 0 || sentPackets > 0;
      item.prep = startSentencePreparation(prepareSentence, item.sentence);
      if (item.prefetched) ttsPrefetchCount += 1;
    }
  }

  async function runBeforeFirstSpeech() {
    if (typeof onBeforeFirstSpeech === 'function' && !firstSpeechHookRan) {
      firstSpeechHookRan = true;
      await onBeforeFirstSpeech();
    }
  }

  function ensureTtsStarted() {
    if (startedTts || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') return;
    cancelPhotoPose(device);
    if (device?.activeStreamSpeaker && device.activeStreamSpeaker !== speakerApi) {
      void device.activeStreamSpeaker.abort?.().catch?.(() => {});
    }
    const nextEpoch = (Number(device?.audioEpoch) || 0) + 1;
    if (device) {
      device.audioEpoch = nextEpoch;
      device.activeStreamSpeaker = speakerApi;
    }
    audioEpoch = nextEpoch;
    startedTts = true;
    if (ttsStartAt === null) ttsStartAt = Date.now();
    // Send tts:start FIRST so firmware schedules SetDeviceState(Speaking) + ResetDecoder() before LVGL lock work.
    device.onReplyPlayback?.(true);
    device.conn.sendJson(buildTtsState('start'));
    const spokenEmotion = holdStumped ? stumpedEmotion(device) : (emotion && emotion !== 'neutral' ? emotion : 'happy');
    device.conn.sendJson(buildEmotionMessage(spokenEmotion));
    hardwareCtrl?.setFeedbackState?.(device, spokenEmotion === 'sad' ? 'error' : 'speaking', { emitEmotion: false });
  }

  function ensureTtsStopped() {
    if (device && device.activeStreamSpeaker === speakerApi) device.activeStreamSpeaker = null;
    if (!startedTts || stoppedTts) return;
    stoppedTts = true;
    if (!isStaleEpoch() && device?.conn?.readyState === 'open') {
      device.onReplyPlayback?.(false);
      if (holdStumped && !effectiveSignal.aborted) holdStumpedReply(device, signal, hardwareCtrl, audioEpoch);
      device.conn.sendJson(buildTtsState('stop'));
    }
  }

  function notifyWorker() {
    if (wakeWorker) {
      const resolve = wakeWorker;
      wakeWorker = null;
      resolve();
    }
  }

  function startWorkerIfNeeded() {
    if (workerPromise) return;
    workerPromise = (async () => {
      try {
        while (true) {
          if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
          if (bidiWaitBeforeWorker) {
            const waitBidi = bidiWaitBeforeWorker;
            bidiWaitBeforeWorker = null;
            await waitBidi;
            if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
          }
          if (queue.length === 0) {
            if (finishing || suppressMidTurnStreaming) break;
            await new Promise((resolve) => {
              const onAbort = () => {
                if (wakeWorker === finishWait) {
                  wakeWorker = null;
                  resolve();
                }
              };
              const finishWait = () => {
                effectiveSignal.removeEventListener('abort', onAbort);
                resolve();
              };
              wakeWorker = finishWait;
              if (effectiveSignal.aborted) {
                wakeWorker = null;
                resolve();
              } else {
                effectiveSignal.addEventListener('abort', onAbort, { once: true });
              }
            });
            continue;
          }

          const item = queue.shift();
          inFlightCount += 1;
          activeNeedsPrep = true;
          const chunk = pauses.startChunk(item.enqueuedAt);
          try {
            let handledByStream = false;
            if (item.streamDirect && canSynth) {
              let sentenceStarted = false;
              const streamCtrl = new AbortController();
              const onEffAbort = () => { if (!streamCtrl.signal.aborted) streamCtrl.abort(effectiveSignal.reason); };
              if (effectiveSignal.aborted || suppressMidTurnStreaming) onEffAbort();
              else effectiveSignal.addEventListener('abort', onEffAbort, { once: true });
              activeStreamAbort = streamCtrl;
              try {
                const streamOut = await streamDirectTtsToDevice({
                  ...downlinkOpts,
                  ...(firstAudioAt !== null ? { leadInSilenceMs: 0 } : {}),
                  device, text: item.sentence, synthOpts, speechProvider, audioCodec,
                  expectedAudioEpoch: () => audioEpoch,
                  signal: streamCtrl.signal,
                  onBeforeFirstPacket: async () => {
                    if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') return false;
                    await runBeforeFirstSpeech();
                    if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') return false;
                    ensureTtsStarted();
                    if (isStaleEpoch()) return false;
                    startSentence(item.sentence);
                    sentenceStarted = true;
                    await waitForTtsStartSettle(ttsStartAt, ttsStartAudioDelayMs, streamCtrl.signal);
                    return !(suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open');
                  },
                  onChunkStarted: () => agentTrace?.spokenChunks?.push(item.sentence),
                  onFirstPacket: ({ firstPacketMs }) => {
                    if (ttsFirstMs === null && typeof firstPacketMs === 'number') ttsFirstMs = firstPacketMs;
                    const at = Date.now();
                    firstAudioAt ??= at;
                    chunk.firstPacket(at, at - firstPacketMs);
                    activeNeedsPrep = false;
                    fillPrefetchWindow();
                  },
                });
                if (streamOut.handled) {
                  handledByStream = true;
                  sentPackets += streamOut.sentPackets;
                  if (typeof device.downlinkPackets === 'number') device.downlinkPackets += streamOut.sentPackets;
                  if (sentenceStarted && !suppressMidTurnStreaming && !effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open') {
                    device.conn.sendJson(buildTtsState('sentence_end', item.sentence));
                    spokenSentences += 1;
                  }
                }
              } catch (streamErr) {
                handledByStream = true;
                if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
                if (!sentenceStarted) {
                  await runBeforeFirstSpeech();
                  if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
                  ensureTtsStarted();
                  if (isStaleEpoch()) break;
                  startSentence(item.sentence);
                  sentenceStarted = true;
                }
                recordTtsFailure(streamErr);
                if (!effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open') {
                  device.conn.sendJson(buildTtsState('sentence_end', item.sentence));
                  spokenSentences += 1;
                }
              } finally {
                if (activeStreamAbort === streamCtrl) activeStreamAbort = null;
                effectiveSignal.removeEventListener('abort', onEffAbort);
              }
            }
            if (handledByStream) continue;

            const job = item.prep || startSentencePreparation(prepareSentence, item.sentence);
            if (item.prefetched && job.hasAudio) ttsPrefetchHits += 1;
            const prepared = await job.promise;
            activeNeedsPrep = false;
            fillPrefetchWindow();
            if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
            if (ttsFirstMs === null && typeof prepared.synthMs === 'number') ttsFirstMs = prepared.synthMs;
            await runBeforeFirstSpeech();
            if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
            ensureTtsStarted();
            if (isStaleEpoch()) break;
            startSentence(item.sentence);
            if (prepared.error) {
              recordTtsFailure(prepared.error);
            } else if (prepared.audio?.length > 0) {
              await waitForTtsStartSettle(ttsStartAt, ttsStartAudioDelayMs, settleAbort.signal);
              if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
              const pktCount = await sendDownlinkAudio(device, prepared.audio, {
                ...downlinkOpts,
                expectedAudioEpoch: audioEpoch, preparedPackets: prepared.preparedPackets,
                onFirstPacket: (at) => {
                  agentTrace?.spokenChunks?.push(item.sentence);
                  firstAudioAt ??= at;
                  chunk.firstPacket(at, job.startedAt, job.readyAt);
                },
              });
              sentPackets += pktCount;
              if (typeof device.downlinkPackets === 'number') device.downlinkPackets += pktCount;
            } else if (!canSynth) firstSubtitleAt ??= Date.now();
            if (effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
            device.conn.sendJson(buildTtsState('sentence_end', item.sentence));
            spokenSentences += 1;
          } finally {
            chunk.end();
            activeNeedsPrep = false;
            inFlightCount -= 1;
            fillPrefetchWindow();
          }
        }
      } finally {
        if (startedTts && (finishing || suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open')) {
          if (!effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open') {
            await pacer.drain(effectiveSignal);
          }
          ensureTtsStopped();
          if (suppressMidTurnStreaming && !finishing && !effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open') {
            hardwareCtrl?.setFeedbackState?.(device, 'thinking');
          }
        }
      }
    })();
  }

  function handoffBidiPreAudio() {
    if (bidiHandedOff) return;
    bidiHandedOff = true;
    bidi?.abort?.();
    if (bidiSentences.length === 0) return;
    const pending = bidiSentences.splice(0);
    for (let idx = 0; idx < pending.length; idx += 1) {
      const s = pending[idx];
      const useStream = queue.length === 0 && inFlightCount === 0 && spokenSentences === 0 && idx === 0 && allowDirectStream && canSynth;
      queue.push({ sentence: s, streamDirect: useStream, enqueuedAt: Date.now() });
    }
    fillPrefetchWindow();
  }

  function finishBidiPlayback(result) {
    sentPackets += result.sentPackets;
    if (typeof device.downlinkPackets === 'number') device.downlinkPackets += result.sentPackets;
    if (bidiSubtitle && !suppressMidTurnStreaming && !effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open') {
      device.conn.sendJson(buildTtsState('sentence_end', bidiSubtitle));
      bidiSubtitle = '';
      spokenSentences += bidiSentences.length;
      bidiSentences = [];
    }
  }

  function schedulePostStartBidiDrain() {
    if (bidiHandedOff || !bidi) return;
    bidiHandedOff = true;
    bidiWaitBeforeWorker = (async () => {
      const r = await bidi.finish();
      bidiChunk?.end();
      finishBidiPlayback(r);
    })();
  }

  function pushToQueue(sentence, { allowOverflow = false } = {}) {
    const clean = allowOverflow ? String(sentence || '').trim() : stripAlreadySpokenPrefix(sentence, enqueuedChunkTexts);
    if (!clean || effectiveSignal.aborted || isStaleEpoch()) return 0;
    const enqueuedAt = Date.now();
    if (!allowOverflow && countAllocatedSentences() >= maxSentences) {
      streamTruncated = true;
      return 0;
    }
    enqueuedChunkTexts.push(clean);
    if (clean.includes(DETAIL_HINT)) detailHintQueued = true;
    spokenChars += clean.length + 1;
    const isFirstSentence = enqueuedSentences === 0;
    enqueuedSentences += 1;
    if (bidi && !bidiHandedOff && !bidi.isUnavailable() && queue.length === 0 && inFlightCount === 0 && bidi.pushText(clean)) {
      bidiChunk ??= pauses.startChunk(enqueuedAt);
      bidiSentences.push(clean);
      if (!trackBidi && startedTts && !suppressMidTurnStreaming && !effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open') {
        if (bidiSubtitle) device.conn.sendJson(buildTtsState('sentence_end', bidiSubtitle));
        bidiSubtitle = clean;
        startSentence(clean);
      }
      return 1;
    }
    if (!bidiHandedOff && bidi && bidi.hasSentText()) {
      if (!startedTts) handoffBidiPreAudio();
      else schedulePostStartBidiDrain();
    }
    queue.push({ sentence: clean, streamDirect: isFirstSentence && allowDirectStream && canSynth, enqueuedAt });
    fillPrefetchWindow();
    return 1;
  }

  function flushCoalesced() {
    const text = coalesceBuf.trim();
    coalesceBuf = '';
    if (!text) return 0;
    const added = pushToQueue(text);
    if (added > 0 && queue.length > 0) {
      startWorkerIfNeeded();
      notifyWorker();
    }
    return added;
  }

  function enqueueRawChunk(rawChunk, { flush = false } = {}) {
    if (!rawChunk || effectiveSignal.aborted) return flush ? flushCoalesced() : 0;
    const remainingSentences = Math.max(0, maxSentences - countAllocatedSentences());
    const remainingChars = Math.max(0, maxChars - spokenChars - coalesceBuf.length);
    if (remainingSentences === 0 || remainingChars <= 0) {
      if (extractSpokenSentences(rawChunk, { maxSentences: 1, maxChars: 64 }).sentences.length > 0) streamTruncated = true;
      return flush ? flushCoalesced() : 0;
    }
    const { sentences, truncated, hadCodeBlocks } = extractSpokenSentences(rawChunk, {
      maxSentences: remainingSentences,
      maxChars: remainingChars,
    });
    if (truncated || hadCodeBlocks) streamTruncated = true;
    let added = 0;
    for (const sentence of sentences) {
      if (!sentence || sentence === DETAIL_HINT) continue;
      if (countAllocatedSentences() >= maxSentences) {
        streamTruncated = true;
        break;
      }
      const canUseLiveBidi = Boolean(bidi && !bidiHandedOff && !bidi.isUnavailable() && queue.length === 0 && inFlightCount === 0);
      if ((enqueuedSentences === 0 || canUseLiveBidi) && !coalesceBuf) {
        added += pushToQueue(sentence);
        continue;
      }
      const combined = coalesceBuf ? `${coalesceBuf} ${sentence}` : sentence;
      if (combined.length > STREAMING_COALESCE_MAX_CHARS && coalesceBuf) {
        added += pushToQueue(coalesceBuf);
        coalesceBuf = sentence;
      } else {
        coalesceBuf = combined;
      }
      if (coalesceBuf.length >= STREAMING_COALESCE_MIN_CHARS) {
        added += pushToQueue(coalesceBuf);
        coalesceBuf = '';
      }
    }
    if (flush && coalesceBuf) {
      added += pushToQueue(coalesceBuf);
      coalesceBuf = '';
    }
    if (added > 0 && queue.length > 0) {
      startWorkerIfNeeded();
      notifyWorker();
    }
    return added;
  }

  function noteSuppression(reason) {
    streamSuppressCount += 1;
    if (reason === 'tool') streamToolSuppressCount += 1;
    if (!streamSuppressReason || reason === 'tool') streamSuppressReason = reason;
  }

  function suppressStreaming(reason) {
    noteSuppression(reason);
    if (suppressMidTurnStreaming) return;
    suppressMidTurnStreaming = true;
    if (agentTrace && !agentTrace.replyReady) agentTrace.reply = '';
    pendingRaw = '';
    coalesceBuf = '';
    queue.length = 0;
    if (!settleAbort.signal.aborted) settleAbort.abort(new Error(`Mid-turn streaming suppressed: ${reason}`));
    bidi?.interrupt?.();
    if (activeStreamAbort && !activeStreamAbort.signal.aborted) {
      activeStreamAbort.abort(new Error(`Mid-turn streaming suppressed: ${reason}`));
    }
    notifyWorker();
  }

  function notifyTool(ev) {
    if (finishing || effectiveSignal.aborted || !isRealToolExecutionEvent(ev)) return;
    if (streamSuppressReason === 'tool' && String(ev?.phase || '').toLowerCase() === 'finish') return;
    suppressStreaming('tool');
  }

  function pushDelta({ delta = '', textEpoch = activeEpoch, textEnd = null, archivedText = undefined } = {}) {
    if (finishing || missedPrefix || suppressMidTurnStreaming || effectiveSignal.aborted || agentTrace?.filterReplay) return;
    const nextEpoch = Number.isFinite(Number(textEpoch)) ? Number(textEpoch) : activeEpoch;
    if (nextEpoch !== activeEpoch || archivedText !== undefined) {
      // A textEpoch advance / archivedText reset signals multi-step tool commentary;
      // discard intermediate buffered text instead of speaking it and defer TTS until turn completion.
      epochRawReceived = 0;
      epochFullText = '';
      activeEpoch = nextEpoch;
      suppressStreaming('epoch_reset');
      return;
    }
    if (typeof delta !== 'string' || !delta) return;
    if (firstDeltaAt === null && delta.trim().length > 0) firstDeltaAt = Date.now();
    if (epochRawReceived === 0 && Number.isFinite(Number(textEnd)) && Number(textEnd) > delta.length) {
      // Joined mid-stream and missed the opening characters: fall back to finalContent cleanly
      if (!startedTts && queue.length === 0 && inFlightCount === 0 && spokenSentences === 0) {
        missedPrefix = true;
        noteSuppression('missed_prefix');
        return;
      }
    }
    epochRawReceived += delta.length;
    epochFullText += delta;
    if (agentTrace) agentTrace.reply = stripStumpedMarkers(epochFullText);
    pendingRaw += delta;
    if (!startedTts && countAllocatedSentences() === 0 && isPotentialControlPrefix(stripStumpedMarkers(epochFullText))) return;
    const { readyRaw, remainder } = splitCompletedStreamingSentences(pendingRaw, { earlySplit: countAllocatedSentences() === 0 });
    if (readyRaw) {
      pendingRaw = remainder;
      enqueueRawChunk(stripStumpedMarkers(readyRaw));
    }
  }

  async function finish(finalContent, { fallbackSpeak, stumped = analyzeStumpedReply(finalContent).stumped } = {}) {
    const hasStreamedAny = startedTts || countAllocatedSentences() > 0 || Boolean(coalesceBuf);
    if (!hasStreamedAny || suppressMidTurnStreaming) {
      if (!streamSuppressReason) noteSuppression('no_delta');
      finishing = true;
      bidi?.interrupt?.();
      await bidi?.waitSettled?.();
      bidiChunk?.end();
      notifyWorker();
      if (workerPromise) await workerPromise;
      ensureTtsStopped();
      detachExternalAbort();
      const suppression = {
        streamSuppressed: true, streamSuppressedByTool: streamToolSuppressCount > 0,
        streamSuppressCount, streamToolSuppressCount, streamSuppressReason,
      };
      if (!effectiveSignal.aborted && !isStaleEpoch() && typeof fallbackSpeak === 'function') {
        await runBeforeFirstSpeech();
        if (!effectiveSignal.aborted && !isStaleEpoch()) {
          const res = await fallbackSpeak(stripStumpedMarkers(finalContent).trim()) || {};
          return { ...res, streamed: false, firstDeltaAt, ...suppression,
            fallbackFirstAudioAt: res.firstAudioAt,
            ...mergePlaybackPauseMetrics(getPlaybackMetrics(), res),
          };
        }
      }
      return { streamed: false, spokenSentences, sentPackets, ttsErrors, firstDeltaAt, ttsFirstMs, ttsTotalMs: null, ...suppression, ...getPlaybackMetrics() };
    }

    // Decide against the complete reply: a later fault must veto an early marker.
    holdStumped = stumped;
    if (stumped && startedTts && !effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open') {
      device.conn.sendJson(buildEmotionMessage(stumpedEmotion(device)));
    }
    const missingTail = computeStreamingFinalTail(epochFullText, finalContent);
    if (missingTail) pendingRaw += missingTail;
    const dedupedPending = stripAlreadySpokenPrefix(stripStumpedMarkers(pendingRaw), enqueuedChunkTexts);
    pendingRaw = '';
    if ((dedupedPending || coalesceBuf) && !effectiveSignal.aborted) {
      enqueueRawChunk(dedupedPending, { flush: true });
    }
    if (streamTruncated && !detailHintQueued && !effectiveSignal.aborted) {
      if (pushToQueue(DETAIL_HINT, { allowOverflow: true }) > 0 && queue.length > 0) {
        startWorkerIfNeeded();
        notifyWorker();
      }
    }
    if (bidi && !bidiHandedOff && bidi.hasSentText()) {
      const bidiRes = await bidi.finish();
      bidiChunk?.end();
      if (!bidiHandedOff) {
        if (bidiRes.fallbackNeeded && bidiSentences.length > 0 && !suppressMidTurnStreaming && !effectiveSignal.aborted && !isStaleEpoch()) {
          handoffBidiPreAudio();
          startWorkerIfNeeded();
        } else {
          finishBidiPlayback(bidiRes);
          if (bidiRes.error) recordTtsFailure(bidiRes.error);
          if (startedTts && !workerPromise && queue.length === 0 && !effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open') {
            await pacer.drain(effectiveSignal);
          }
        }
      }
    } else if (bidi && !bidiHandedOff) {
      bidi.abort();
    }
    finishing = true;
    notifyWorker();
    if (workerPromise) await workerPromise;
    ensureTtsStopped();
    detachExternalAbort();
    if (lastDiagnostics && sentPackets > 0) {
      lastDiagnostics.lastTtsPackets = sentPackets;
      lastDiagnostics.lastTtsAt = new Date().toISOString();
      lastDiagnostics.lastTtsMuted = volume === 0;
      if (ttsErrors === 0) {
        lastDiagnostics.lastTtsError = null;
        syncDiagnosticsLastError(lastDiagnostics);
      }
    }
    if (!effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open' && !hasActivePhotoPose(device)) {
      const nextState = device.listening ? 'listening' : 'idle';
      if (hardwareCtrl?.setFeedbackState) {
        hardwareCtrl.setFeedbackState(device, nextState, { preservePendingPose: true });
      } else {
        device.conn.sendJson(buildEmotionMessage(nextState === 'listening' ? 'curious' : 'sleepy'));
      }
    }
    return {
      streamed: true, spokenSentences, sentPackets, ttsErrors, firstDeltaAt, ttsFirstMs,
      ttsTotalMs: ttsStartAt !== null ? Math.max(0, Date.now() - ttsStartAt) : null,
      ttsMuted: sentPackets > 0 && volume === 0,
      streamSuppressed: false, streamSuppressedByTool: false, streamSuppressCount: 0, streamToolSuppressCount: 0, streamSuppressReason: '',
      ...getPlaybackMetrics(),
    };
  }

  async function abort() {
    finishing = true;
    queue.length = 0;
    bidi?.interrupt?.();
    if (!internalAbort.signal.aborted) internalAbort.abort(new Error('Streaming speaker aborted'));
    await bidi?.waitSettled?.();
    notifyWorker();
    if (workerPromise) await workerPromise;
    ensureTtsStopped();
    detachExternalAbort();
  }

  speakerApi = { pushDelta, notifyTool, finish, abort, hasSentReplyAudio: () => firstAudioAt !== null };
  return speakerApi;
}

export async function runStreamingTurnReply({
  hubClient, sessionId, turnId, device, signal, stage, sessionRouter, speakToDevice,
  speechProvider, audioCodec, volume, rate = '', speed = null, pitch = '',
  downlinkPacing, downlinkPrebufferFrames, hardwareCtrl, lastDiagnostics, agentTrace = null,
  telemetry = null, onBeforeFirstSpeech = null, onFirstReplyDelta = null, onToolEvent = null, onBackgroundTimeout = null, logger, agentDispatchAt = Date.now(),
}) {
  let beforeFirstSpeechCalled = false;
  const ensureBeforeFirstSpeech = typeof onBeforeFirstSpeech === 'function'
    ? async () => {
      if (beforeFirstSpeechCalled) return;
      beforeFirstSpeechCalled = true;
      await onBeforeFirstSpeech();
    }
    : null;
  const streamingSpeaker = createStreamingSpeaker({
    device, emotion: 'happy', rate, speed, pitch, volume, signal,
    speechProvider, audioCodec, downlinkPacing, downlinkPrebufferFrames,
    hardwareCtrl, lastDiagnostics, agentTrace,
    onTtsError: () => { if (telemetry) telemetry.ttsErrors += 1; },
    onBeforeFirstSpeech: ensureBeforeFirstSpeech,
    logger,
  });
  let waitResult;
  try {
    waitResult = await waitForVoiceTurnReply({ hubClient, sessionId, turnId, signal, speaker: streamingSpeaker, onFirstReplyDelta, onToolEvent, logger });
  } catch (err) {
    try { await streamingSpeaker.abort(); } catch { logger?.warn?.('[stackchan-gateway] Failed to stop streaming after voice turn error'); }
    throw err;
  }
  const { reply } = waitResult;
  if (reply?.status === 'timeout') {
    logger?.warn?.(`[stackchan-gateway] Turn reply timed out (reason=${reply.timeoutReason || 'timeout'}, extensions=${reply.leaseExtensions ?? 0}, elapsedMs=${reply.elapsedMs ?? (Date.now() - agentDispatchAt)})`);
  }
  const replyReadyAt = Date.now();
  const baseAgentMetrics = buildAgentTimingMetrics(reply?.message, { ...waitResult, agentDispatchAt, replyReadyAt });
  if (agentTrace) agentTrace.toolCalls = baseAgentMetrics.toolCalls ?? 0;
  const noSpeechMetrics = { ...baseAgentMetrics, streamed: false, spokenSentences: 0, sentPackets: 0, ttsFirstMs: null, ttsTotalMs: null, firstAudioAt: null };
  if (signal?.aborted || reply.status === 'aborted') {
    await streamingSpeaker.abort();
    return { reply, completed: false, metrics: noSpeechMetrics };
  }
  if (reply.status !== 'completed' || !reply.content) {
    if (agentTrace) agentTrace.completed = true;
    await streamingSpeaker.abort();
    const alreadySpoke = streamingSpeaker.hasSentReplyAudio();
    const handedOff = reply.status === 'timeout' && !signal?.aborted && !alreadySpoke && typeof onBackgroundTimeout === 'function'
      ? Boolean(onBackgroundTimeout({ sessionId, turnId, deviceId: device?.id || '', reply }))
      : false;
    if (!alreadySpoke && !signal?.aborted) {
      if (ensureBeforeFirstSpeech) await ensureBeforeFirstSpeech();
      if (!signal?.aborted) {
        if (handedOff) {
          stage?.updateSubtitle?.({ author: 'StackChan', text: BACKGROUND_HANDOFF_PHRASE, emotion: 'neutral', session: sessionRouter?.getActiveSession?.() });
          await speakToDevice(device, BACKGROUND_HANDOFF_PHRASE, { emotion: 'neutral', signal });
        } else {
          await speakToDevice(device, '抱歉，助手暂时没有返回结果。', { emotion: 'sad', signal });
        }
      }
    }
    return { reply, completed: false, ...(handedOff ? { backgrounded: true } : {}), metrics: noSpeechMetrics };
  }
  const { text, stumped } = analyzeStumpedReply(reply.content);
  const directive = parseAgentReplyDirective(text);
  if (directive.silent) {
    if (agentTrace) agentTrace.completed = true;
    await streamingSpeaker.abort();
    return { reply, completed: true, silent: true, enterPassive: directive.enterPassive,
      silentReason: directive.silentReason || '', spokenText: '', metrics: noSpeechMetrics };
  }
  const spoken = directive.spokenText || (stumped ? STUMPED_LINE : text);
  const effectiveReplyText = agentTrace?.filterReplay ? agentTrace.filterReplay(spoken) : spoken;
  if (!effectiveReplyText) {
    await streamingSpeaker.abort();
    return { reply: { ...reply, content: '' }, completed: true, spokenText: '', metrics: noSpeechMetrics };
  }
  if (agentTrace) { agentTrace.reply = effectiveReplyText; agentTrace.replyReady = true; }
  const voice = { ...(rate ? { rate } : {}), ...(speed != null ? { speed } : {}), ...(pitch != null && pitch !== '' ? { pitch } : {}) };
  stage.updateSubtitle({ author: 'StackChan', text: effectiveReplyText, emotion: stumped ? stumpedEmotion(device) : 'happy', session: sessionRouter.getActiveSession() });
  const speakResult = await streamingSpeaker.finish(reply.content, {
    stumped,
    fallbackSpeak: () => stumped
      ? speakStumpedReply(device, effectiveReplyText, { signal, hardwareCtrl, speakToDevice, logger, agentTrace, ...voice })
      : speakToDevice(device, effectiveReplyText, { emotion: 'happy', ...voice, signal, agentTrace }),
  });
  return {
    reply: { ...reply, content: text || effectiveReplyText }, completed: true, silent: false, enterPassive: directive.enterPassive, spokenText: effectiveReplyText,
    metrics: {
      ...speakResult, ...baseAgentMetrics, streamed: Boolean(speakResult?.streamed), spokenSentences: speakResult?.spokenSentences ?? 0,
      sentPackets: speakResult?.sentPackets ?? 0, ttsFirstMs: speakResult?.ttsFirstMs ?? null, ttsTotalMs: speakResult?.ttsTotalMs ?? null,
      ttsMuted: speakResult?.ttsMuted === true,
      ttsUnderruns: speakResult?.ttsUnderruns ?? null, ttsMaxGapMs: speakResult?.ttsMaxGapMs ?? null, firstAudioAt: speakResult?.firstAudioAt ?? null,
      preTtsWaitMs: speakResult?.firstAudioAt == null ? null : Math.max(0, speakResult.firstAudioAt - agentDispatchAt),
      fallbackSynthWaitMs: speakResult?.fallbackFirstAudioAt == null ? null : Math.max(0, speakResult.fallbackFirstAudioAt - replyReadyAt),
    },
  };
}
