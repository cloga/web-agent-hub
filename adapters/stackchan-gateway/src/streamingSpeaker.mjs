import { STACKCHAN_MSG, encodeStackChanFrame, buildTtsState, buildEmotionMessage } from './protocol.mjs';
import { extractSpokenSentences } from './spokenFilter.mjs';
import { createDownlinkPacer, prepareDownlinkPackets, sendDownlinkAudio } from './audioCodec.mjs';
import { canUseDirectStreamingTts, streamDirectTtsToDevice } from './streamingTtsPipe.mjs';
import { classifySpeechError, syncDiagnosticsLastError } from './speechErrors.mjs';

const STREAMING_COALESCE_MIN_CHARS = 24;
const STREAMING_COALESCE_MAX_CHARS = 90;

export const VOICE_TURN_PROMPT_PREFIX =
  '[StackChan 语音对话] 请保持正常思考深度，但回复请用自然口语、直接给结论（优先 1~3 句，避免长列表、表格和 Markdown 格式）；调用工具排查期间不要输出中间进度或英文过程说明，直接静默执行工具，最后只输出最终口语结论；如需展示长内容请简述要点并提示在网页端查看。'
  + '（本机内置免等待语音口令：模式「快速模式 / 均衡模式 / 深入思考模式」、声纹「记住我的声音，我是XXX / 开启声纹过滤 / 关闭声纹过滤 / 清空声纹」、控制「大声点 / 小声点 / 换个音色 / 看我 / 回正 / 暂停 / 继续 / 闭嘴 / 新开对话 / 玩狼人杀 / 你会哪些口令」，用户询问用法时可直接告知。）';

export function isRealToolExecutionEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  if (Number(ev.totalCount) > 0 || Number(ev.activeCount) > 0) return true;
  const phase = String(ev.phase || '').trim().toLowerCase();
  if (phase === 'start' || phase === 'finish') return true;
  if (String(ev.name || '').trim()) return true;
  const label = String(ev.label || '').trim();
  if (/(?:^|：|:)\s*正在调用\s+\S/.test(label)) return true;
  return false;
}

export function buildVoiceTurnPrompt(
  transcript,
  { enabled = true, speakerCount = 0, formattedText = '', speakerName = '', presetHint = '' } = {},
) {
  const clean = String(transcript || '').trim();
  const cleanFormatted = String(formattedText || '').trim();
  const cleanSpeaker = String(speakerName || '').trim();
  const cleanPresetHint = String(presetHint || '').trim();
  if (!clean && !cleanFormatted) return '';
  const count = Number.isFinite(Number(speakerCount)) ? Math.floor(Number(speakerCount)) : 0;
  const isMultiSpeaker = count > 1 && Boolean(cleanFormatted);
  if (!enabled) return isMultiSpeaker ? cleanFormatted : clean;
  const prefix = cleanPresetHint ? `${VOICE_TURN_PROMPT_PREFIX}\n${cleanPresetHint}` : VOICE_TURN_PROMPT_PREFIX;
  if (isMultiSpeaker) {
    const primaryHint = cleanSpeaker ? `(主说话人：${cleanSpeaker})` : '';
    return `${prefix}\n（注：本段语音检测到 ${count} 位说话人${primaryHint}，请结合语义区分主对话者与背景/旁人话语）\n\n用户语音：\n${cleanFormatted}`;
  }
  if (cleanSpeaker) {
    return `${prefix}\n\n用户语音（说话人：${cleanSpeaker}）：${clean}`;
  }
  return `${prefix}\n\n用户语音：${clean}`;
}

export function splitCompletedStreamingSentences(buffer, { earlySplit = false, earlyMinChars = 12 } = {}) {
  const text = String(buffer || '');
  if (!text) return { readyRaw: '', remainder: '' };

  // Never split inside an unclosed fenced code block
  const fenceMatches = text.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return { readyRaw: '', remainder: text };
  }

  const safeEarlyMinChars = Math.max(1, Math.floor(Number(earlyMinChars) || 12));
  let cutIndex = -1;
  let earlyCutIndex = -1;
  let lineStart = 0;
  let inCodeFence = false;
  for (let i = 0; i < text.length; i += 1) {
    if (text.startsWith('```', i)) {
      inCodeFence = !inCodeFence;
      i += 2;
      continue;
    }
    const ch = text[i];
    if (inCodeFence) {
      if (ch === '\n') lineStart = i + 1;
      continue;
    }
    if (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?') {
      cutIndex = i + 1;
    } else if (ch === '.' && i + 1 < text.length && /\s/.test(text[i + 1])) {
      cutIndex = i + 1;
    } else if (ch === '\n') {
      const line = text.slice(lineStart, i).trim();
      if (line.length >= 12 && /[\p{L}\p{N}]/u.test(line)) {
        cutIndex = i + 1;
      }
      lineStart = i + 1;
    } else if (earlySplit && earlyCutIndex === -1 && cutIndex === -1) {
      const isClausePunct =
        ch === '，' ||
        ch === '；' ||
        ch === '：' ||
        ((ch === ';' || ch === ':' || ch === ',') && i + 1 < text.length && /\s/.test(text[i + 1]));
      if (isClausePunct) {
        const prefix = text.slice(0, i).trim();
        if (prefix.length >= safeEarlyMinChars && /[\p{L}\p{N}]/u.test(prefix)) {
          earlyCutIndex = i + 1;
        }
      }
    }
  }

  const finalCut = cutIndex > 0 ? cutIndex : earlyCutIndex;
  if (finalCut <= 0) return { readyRaw: '', remainder: text };
  return {
    readyRaw: text.slice(0, finalCut),
    remainder: text.slice(finalCut),
  };
}

export function createStreamingSpeaker({
  device,
  emotion = 'happy',
  style = '',
  voice = '',
  volume = null,
  signal = null,
  speechProvider = null,
  audioCodec = null,
  downlinkPacing = true,
  downlinkPrebufferFrames = 5,
  hardwareCtrl = null,
  lastDiagnostics = null,
  preservePrimaryError = false,
  onTtsError = null,
  onBeforeFirstSpeech = null,
  logger = console,
  maxSentences = 8,
  maxChars = 600,
} = {}) {
  let activeEpoch = 0;
  let audioEpoch = null;
  const isStaleEpoch = () => audioEpoch !== null && Number(device?.audioEpoch || 0) !== audioEpoch;
  let speakerApi = null;
  let epochRawReceived = 0;
  let epochFullText = '';
  let missedPrefix = false;
  let suppressMidTurnStreaming = false;
  let pendingRaw = '';
  let startedTts = false;
  let stoppedTts = false;
  let firstSpeechHookRan = false;
  let spokenSentences = 0;
  let spokenChars = 0;
  let sentPackets = 0;
  let ttsErrors = 0;
  let finishing = false;
  let firstDeltaAt = null;
  let ttsStartAt = null;
  let firstAudioAt = null;
  let ttsFirstMs = null;

  const queue = []; // Array<{ sentence: string, prep: Promise<{ audio, preparedPackets, error? }> }>
  const internalAbort = new AbortController();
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
  let wakeWorker = null;
  let workerPromise = null;

  const canSynth = Boolean(speechProvider?.configured && typeof speechProvider.synthesize === 'function');
  const synthOpts = voice ? { style, voice } : { style };
  const pacer = createDownlinkPacer({
    frameDurationMs: device?.audioFrameDurationMs || 60,
    prebufferFrames: downlinkPrebufferFrames,
    pacing: downlinkPacing,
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
  };
  let enqueuedSentences = 0;
  let coalesceBuf = '';
  let activeStreamAbort = null;
  const allowDirectStream = canUseDirectStreamingTts({ device, speechProvider, audioCodec });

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
    if (!canSynth || effectiveSignal.aborted || device?.conn?.readyState !== 'open') {
      return Promise.resolve({ audio: null, preparedPackets: null, synthMs: null });
    }
    return (async () => {
      const synthStart = Date.now();
      try {
        const synth = await speechProvider.synthesize(sentence, synthOpts);
        const synthMs = Math.max(0, Date.now() - synthStart);
        if (effectiveSignal.aborted || device?.conn?.readyState !== 'open' || !synth?.audio?.length) {
          return { audio: null, preparedPackets: null, synthMs };
        }
        const preparedPackets = await prepareDownlinkPackets(device, synth.audio, { codec: audioCodec, volume, logger });
        return { audio: synth.audio, preparedPackets, synthMs };
      } catch (err) {
        return { audio: null, preparedPackets: null, synthMs: Math.max(0, Date.now() - synthStart), error: err };
      }
    })();
  }

  async function runBeforeFirstSpeech() {
    if (typeof onBeforeFirstSpeech === 'function' && !firstSpeechHookRan) {
      firstSpeechHookRan = true;
      await onBeforeFirstSpeech();
    }
  }

  function ensureTtsStarted() {
    if (startedTts || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') return;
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
    const spokenEmotion = emotion && emotion !== 'neutral' ? emotion : 'happy';
    hardwareCtrl?.setFeedbackState?.(device, spokenEmotion === 'sad' ? 'error' : 'speaking', { emitEmotion: false });
    device.conn.sendJson(buildEmotionMessage(spokenEmotion));
    device.conn.sendJson(buildTtsState('start'));
  }

  function ensureTtsStopped() {
    if (device && device.activeStreamSpeaker === speakerApi) {
      device.activeStreamSpeaker = null;
    }
    if (!startedTts || stoppedTts) return;
    stoppedTts = true;
    if (!isStaleEpoch() && device?.conn?.readyState === 'open') {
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
          if (effectiveSignal.aborted || device?.conn?.readyState !== 'open') break;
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
                  device,
                  text: item.sentence,
                  synthOpts,
                  speechProvider,
                  audioCodec,
                  volume,
                  pacer,
                  encodeFrame: encodeStackChanFrame,
                  opusMsgType: STACKCHAN_MSG.OPUS,
                  expectedAudioEpoch: () => audioEpoch,
                  signal: streamCtrl.signal,
                  pacing: downlinkPacing,
                  prebufferFrames: downlinkPrebufferFrames,
                  drain: false,
                  logger,
                  onBeforeFirstPacket: async () => {
                    if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') return false;
                    await runBeforeFirstSpeech();
                    if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') return false;
                    ensureTtsStarted();
                    if (isStaleEpoch()) return false;
                    device.conn.sendJson(buildTtsState('sentence_start', item.sentence));
                    sentenceStarted = true;
                    return true;
                  },
                  onFirstPacket: ({ firstPacketMs }) => {
                    if (ttsFirstMs === null && typeof firstPacketMs === 'number') ttsFirstMs = firstPacketMs;
                    if (firstAudioAt === null) firstAudioAt = Date.now();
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
                  device.conn.sendJson(buildTtsState('sentence_start', item.sentence));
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

            const prepared = await (item.prep || prepareSentence(item.sentence));
            if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
            if (ttsFirstMs === null && typeof prepared.synthMs === 'number') ttsFirstMs = prepared.synthMs;
            await runBeforeFirstSpeech();
            if (suppressMidTurnStreaming || effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
            ensureTtsStarted();
            if (isStaleEpoch()) break;
            device.conn.sendJson(buildTtsState('sentence_start', item.sentence));
            if (prepared.error) {
              recordTtsFailure(prepared.error);
            } else if (prepared.audio?.length > 0) {
              if (firstAudioAt === null) firstAudioAt = Date.now();
              const pktCount = await sendDownlinkAudio(device, prepared.audio, {
                ...downlinkOpts,
                expectedAudioEpoch: audioEpoch,
                preparedPackets: prepared.preparedPackets,
              });
              sentPackets += pktCount;
              if (typeof device.downlinkPackets === 'number') device.downlinkPackets += pktCount;
            } else if (!canSynth && firstAudioAt === null) {
              firstAudioAt = Date.now();
            }
            if (effectiveSignal.aborted || isStaleEpoch() || device?.conn?.readyState !== 'open') break;
            device.conn.sendJson(buildTtsState('sentence_end', item.sentence));
            spokenSentences += 1;
          } finally {
            inFlightCount -= 1;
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

  function pushToQueue(sentence) {
    if (!sentence || effectiveSignal.aborted) return 0;
    if (spokenSentences + queue.length + inFlightCount >= maxSentences) return 0;
    spokenChars += sentence.length + 1;
    const isFirstSentence = enqueuedSentences === 0;
    enqueuedSentences += 1;
    if (isFirstSentence && allowDirectStream && canSynth) {
      queue.push({ sentence, streamDirect: true, prep: null });
    } else {
      queue.push({ sentence, streamDirect: false, prep: prepareSentence(sentence) });
    }
    return 1;
  }

  function flushCoalesced() {
    const text = coalesceBuf.trim();
    coalesceBuf = '';
    if (!text) return 0;
    const added = pushToQueue(text);
    if (added > 0) {
      startWorkerIfNeeded();
      notifyWorker();
    }
    return added;
  }

  function enqueueRawChunk(rawChunk, { flush = false } = {}) {
    if (!rawChunk || effectiveSignal.aborted || spokenSentences + queue.length + inFlightCount >= maxSentences) {
      return flush ? flushCoalesced() : 0;
    }
    const remainingSentences = Math.max(0, maxSentences - (spokenSentences + queue.length + inFlightCount));
    const remainingChars = Math.max(0, maxChars - spokenChars - coalesceBuf.length);
    if (remainingSentences === 0 || remainingChars <= 0) {
      return flush ? flushCoalesced() : 0;
    }
    const { sentences } = extractSpokenSentences(rawChunk, {
      maxSentences: remainingSentences,
      maxChars: remainingChars,
    });
    let added = 0;
    for (const sentence of sentences) {
      if (!sentence) continue;
      if (spokenSentences + queue.length + inFlightCount >= maxSentences) break;
      // Keep sentence #1 instant for minimum TTFA; coalesce short fragments from sentence #2 onward
      if (enqueuedSentences === 0 && !coalesceBuf) {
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
    if (added > 0) {
      startWorkerIfNeeded();
      notifyWorker();
    }
    return added;
  }

  function suppressStreaming() {
    suppressMidTurnStreaming = true;
    pendingRaw = '';
    coalesceBuf = '';
    queue.length = 0;
    if (activeStreamAbort && !activeStreamAbort.signal.aborted) {
      activeStreamAbort.abort(new Error('Mid-turn streaming suppressed by tool execution'));
    }
    notifyWorker();
  }

  function notifyTool(ev) {
    if (finishing || effectiveSignal.aborted) return;
    if (!isRealToolExecutionEvent(ev)) return;
    suppressStreaming();
  }

  function pushDelta({ delta = '', textEpoch = activeEpoch, textEnd = null, archivedText = undefined } = {}) {
    if (finishing || missedPrefix || suppressMidTurnStreaming || effectiveSignal.aborted) return;
    const nextEpoch = Number.isFinite(Number(textEpoch)) ? Number(textEpoch) : activeEpoch;
    if (nextEpoch !== activeEpoch || archivedText !== undefined) {
      // A textEpoch advance / archivedText reset signals multi-step tool commentary;
      // discard intermediate buffered text instead of speaking it and defer TTS until turn completion.
      epochRawReceived = 0;
      epochFullText = '';
      activeEpoch = nextEpoch;
      suppressStreaming();
      return;
    }
    if (typeof delta !== 'string' || !delta) return;
    if (firstDeltaAt === null && delta.trim().length > 0) firstDeltaAt = Date.now();
    if (epochRawReceived === 0 && Number.isFinite(Number(textEnd)) && Number(textEnd) > delta.length) {
      // Joined mid-stream and missed the opening characters: fall back to finalContent cleanly
      if (!startedTts && queue.length === 0 && inFlightCount === 0 && spokenSentences === 0) {
        missedPrefix = true;
        return;
      }
    }
    epochRawReceived += delta.length;
    epochFullText += delta;
    pendingRaw += delta;
    const { readyRaw, remainder } = splitCompletedStreamingSentences(pendingRaw, {
      earlySplit: spokenSentences === 0 && queue.length === 0 && inFlightCount === 0,
    });
    if (readyRaw) {
      pendingRaw = remainder;
      enqueueRawChunk(readyRaw);
    }
  }

  async function finish(finalContent, { fallbackSpeak } = {}) {
    const hasStreamedAny = startedTts || queue.length > 0 || inFlightCount > 0 || spokenSentences > 0 || Boolean(coalesceBuf);
    if (!hasStreamedAny || suppressMidTurnStreaming) {
      finishing = true;
      notifyWorker();
      if (workerPromise) await workerPromise;
      ensureTtsStopped();
      detachExternalAbort();
      if (!effectiveSignal.aborted && typeof fallbackSpeak === 'function') {
        await runBeforeFirstSpeech();
        if (!effectiveSignal.aborted) {
          const res = await fallbackSpeak(finalContent);
          return { streamed: false, firstDeltaAt, ...(res || {}) };
        }
      }
      return { streamed: false, spokenSentences, sentPackets, ttsErrors, firstDeltaAt, ttsFirstMs: null, ttsTotalMs: null, firstAudioAt: null };
    }

    const cleanFinal = String(finalContent || '');
    if (epochFullText && cleanFinal.startsWith(epochFullText) && cleanFinal.length > epochFullText.length) {
      pendingRaw += cleanFinal.slice(epochFullText.length);
    }
    if ((pendingRaw.trim() || coalesceBuf) && !effectiveSignal.aborted) {
      enqueueRawChunk(pendingRaw, { flush: true });
      pendingRaw = '';
    }
    finishing = true;
    notifyWorker();
    if (workerPromise) await workerPromise;
    ensureTtsStopped();
    detachExternalAbort();
    if (lastDiagnostics && sentPackets > 0) {
      lastDiagnostics.lastTtsPackets = sentPackets;
      lastDiagnostics.lastTtsAt = new Date().toISOString();
      if (ttsErrors === 0) {
        lastDiagnostics.lastTtsError = null;
        syncDiagnosticsLastError(lastDiagnostics);
      }
    }
    if (!effectiveSignal.aborted && !isStaleEpoch() && device?.conn?.readyState === 'open') {
      const nextState = device.listening ? 'listening' : 'idle';
      if (hardwareCtrl?.setFeedbackState) {
        hardwareCtrl.setFeedbackState(device, nextState);
      } else {
        device.conn.sendJson(buildEmotionMessage(nextState === 'listening' ? 'curious' : 'sleepy'));
      }
    }
    return {
      streamed: true,
      spokenSentences,
      sentPackets,
      ttsErrors,
      firstDeltaAt,
      ttsFirstMs,
      ttsTotalMs: ttsStartAt !== null ? Math.max(0, Date.now() - ttsStartAt) : null,
      firstAudioAt,
    };
  }

  async function abort() {
    finishing = true;
    queue.length = 0;
    if (!internalAbort.signal.aborted) internalAbort.abort(new Error('Streaming speaker aborted'));
    notifyWorker();
    if (workerPromise) await workerPromise;
    ensureTtsStopped();
    detachExternalAbort();
  }

  speakerApi = {
    pushDelta,
    notifyTool,
    finish,
    abort,
    hasStreamed: () => !suppressMidTurnStreaming && (startedTts || queue.length > 0 || inFlightCount > 0 || spokenSentences > 0),
  };
  return speakerApi;
}

function finiteNonNeg(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export async function runStreamingTurnReply({
  hubClient,
  sessionId,
  turnId,
  device,
  signal,
  stage,
  sessionRouter,
  speakToDevice,
  speechProvider,
  audioCodec,
  volume,
  downlinkPacing,
  downlinkPrebufferFrames,
  hardwareCtrl,
  lastDiagnostics,
  telemetry = null,
  onBeforeFirstSpeech = null,
  onToolEvent = null,
  logger,
  agentDispatchAt = Date.now(),
}) {
  let firstRawDeltaAt = null;
  let observedToolCount = 0;
  let beforeFirstSpeechCalled = false;
  const ensureBeforeFirstSpeech = typeof onBeforeFirstSpeech === 'function'
    ? async () => {
      if (beforeFirstSpeechCalled) return;
      beforeFirstSpeechCalled = true;
      await onBeforeFirstSpeech();
    }
    : null;
  const streamingSpeaker = createStreamingSpeaker({
    device,
    emotion: 'happy',
    volume,
    signal,
    speechProvider,
    audioCodec,
    downlinkPacing,
    downlinkPrebufferFrames,
    hardwareCtrl,
    lastDiagnostics,
    onTtsError: () => { if (telemetry) telemetry.ttsErrors += 1; },
    onBeforeFirstSpeech: ensureBeforeFirstSpeech,
    logger,
  });
  const deltaSub = typeof hubClient.subscribeTurnDeltas === 'function'
    ? await hubClient.subscribeTurnDeltas(sessionId, turnId, {
      onDelta: (ev) => {
        if (firstRawDeltaAt === null && typeof ev?.delta === 'string' && ev.delta.trim().length > 0) {
          firstRawDeltaAt = Date.now();
        }
        streamingSpeaker.pushDelta(ev);
      },
      onTool: (ev) => {
        if (isRealToolExecutionEvent(ev)) {
          const tc = finiteNonNeg(ev?.totalCount);
          if (tc !== null) observedToolCount = Math.max(observedToolCount, tc);
          else if (String(ev?.phase || '').trim().toLowerCase() === 'start') observedToolCount += 1;
          try { onToolEvent?.(ev); } catch { /* ignore */ }
        }
        streamingSpeaker.notifyTool(ev);
      },
      signal,
    })
    : null;
  let reply;
  try {
    reply = await hubClient.waitForTurnReply(sessionId, turnId, { signal, wakeSource: deltaSub });
  } catch (err) {
    await streamingSpeaker.abort();
    throw err;
  } finally {
    deltaSub?.close?.();
  }
  const replyReadyAt = Date.now();
  const msg = reply?.message || null;
  const rm = msg?.reasoningMeta || null;
  const baseAgentMetrics = {
    agentTtftMs: firstRawDeltaAt !== null
      ? Math.max(0, firstRawDeltaAt - agentDispatchAt)
      : (finiteNonNeg(rm?.ttftMs) ?? finiteNonNeg(msg?.turnTelemetry?.ttftMs)),
    agentTotalMs: Math.max(0, replyReadyAt - agentDispatchAt),
    toolCalls: finiteNonNeg(rm?.toolCalls)
      ?? finiteNonNeg(msg?.toolCallCount)
      ?? finiteNonNeg(msg?.turnTelemetry?.toolCalls)
      ?? finiteNonNeg(msg?.toolTrace?.totalCount)
      ?? (Array.isArray(msg?.toolEvents) && msg.toolEvents.length > 0 ? msg.toolEvents.length : null)
      ?? (observedToolCount > 0 ? observedToolCount : null),
    model: String(
      msg?.effectiveModel
      || rm?.responseEvidence?.model
      || rm?.configuredModel
      || msg?.turnTelemetry?.effectiveModel
      || msg?.model
      || '',
    ).trim(),
  };
  if (signal?.aborted || reply.status === 'aborted') {
    await streamingSpeaker.abort();
    return {
      reply,
      completed: false,
      metrics: { ...baseAgentMetrics, streamed: false, spokenSentences: 0, sentPackets: 0, ttsFirstMs: null, ttsTotalMs: null, firstAudioAt: null },
    };
  }
  if (reply.status !== 'completed' || !reply.content) {
    const alreadySpoke = streamingSpeaker.hasStreamed();
    await streamingSpeaker.abort();
    if (!alreadySpoke) {
      if (ensureBeforeFirstSpeech) await ensureBeforeFirstSpeech();
      if (!signal?.aborted) {
        await speakToDevice(device, '抱歉，助手暂时没有返回结果。', { emotion: 'sad', signal });
      }
    }
    return {
      reply,
      completed: false,
      metrics: { ...baseAgentMetrics, streamed: false, spokenSentences: 0, sentPackets: 0, ttsFirstMs: null, ttsTotalMs: null, firstAudioAt: null },
    };
  }
  stage.updateSubtitle({
    author: 'StackChan',
    text: reply.content,
    emotion: 'happy',
    session: sessionRouter.getActiveSession(),
  });
  const speakResult = await streamingSpeaker.finish(reply.content, {
    fallbackSpeak: (text) => speakToDevice(device, text, { emotion: 'happy', signal }),
  });
  return {
    reply,
    completed: true,
    metrics: {
      ...baseAgentMetrics,
      streamed: Boolean(speakResult?.streamed),
      spokenSentences: speakResult?.spokenSentences ?? 0,
      sentPackets: speakResult?.sentPackets ?? 0,
      ttsFirstMs: speakResult?.ttsFirstMs ?? null,
      ttsTotalMs: speakResult?.ttsTotalMs ?? null,
      firstAudioAt: speakResult?.firstAudioAt ?? null,
    },
  };
}
