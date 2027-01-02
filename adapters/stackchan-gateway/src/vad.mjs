import { transcodeOpusPacketsToPcm16 } from './audioCodec.mjs';
import { computePcm16Rms, DEFAULT_SPEECH_RMS_THRESHOLD } from './asrAudioMetrics.mjs';
export { computePcm16Rms, DEFAULT_SPEECH_RMS_THRESHOLD };

export const DEFAULT_PRE_ROLL_FRAMES = 10;
export const DEFAULT_SILENCE_DURATION_MS = 1100;
export const DEFAULT_COMPLETE_SILENCE_MS = 700;
export const DEFAULT_LONG_UTTERANCE_SILENCE_MS = 2100;
export const DEFAULT_MONOLOGUE_SILENCE_MS = 2700;
export const DEFAULT_INCOMPLETE_SILENCE_MS = 2100;
export const DEFAULT_LONG_INCOMPLETE_SILENCE_MS = 3300;
export const DEFAULT_INACTIVITY_TIMEOUT_MS = 2200;
export const DEFAULT_MAX_UTTERANCE_MS = 60_000;
export const DEFAULT_PARTIAL_GRACE_MS = 350;

const LONG_UTTERANCE_SPEECH_MS = 3200;
const LONG_UTTERANCE_MIN_CHARS = 18;
export const MONOLOGUE_SPEECH_MS = 10_000;
const MONOLOGUE_MIN_CHARS = 45;
const SHORT_COMPLETE_MAX_CHARS = 16;

const SHORT_COMPLETE_ACK_RE =
  /^(?:好|好的|好呀|好啊|好吧|行|行吧|可以|可以的|没问题|没问题的|是的|对|对的|嗯|嗯嗯|明白|明白了|懂了|知道了|收到|谢谢|谢谢你|多谢|感谢|没事|没事了|算了|不用了|拜拜|再见|晚安|早安|你好|哈喽|嗨)[。！？!?]*$/;
const INCOMPLETE_PUNCT_RE = /(?:[,，、；;：:…—-]|\.{2,})$/;
const INCOMPLETE_STUTTER_RE = /([我你他她它这那的就但想说看是在嗯啊哦呃])\1$/;
const INCOMPLETE_FILLER_RE =
  /(?:怎么说呢|那个呢|然后呢|其实呢|就是呢|怎么讲呢|就是啊|其实啊|那个啊|然后啊|怎么说啊|其实吧|就是吧|怎么说吧|那个吧|就是说|我的意思是|我的意思|比如说|比方说|打个比方|换句话说|也就是说|简单来说|怎么说|嗯|呃|额)$/;
const INCOMPLETE_ORDINAL_RE = /第[零〇一二两三四五六七八九十百千万\d]+$/;
const INCOMPLETE_BARE_NUMERAL_RE = /[零〇一二两三四五六七八九十百千万几]$/;
const COMPLETE_NUMERAL_CONTEXT_RE = /(?:调到|调成|设为|调至|设置为|开到|等于|一共|总共|大概|约|差|到)[零〇一二两三四五六七八九十百千万几]+$/;
const INCOMPLETE_DETERMINER_RE = /(?:这个|那个|这些|那些|每个|各个|某个|几个|多少个|一个|两个|三个|一些|一点|这种|那种|这类|那类)$/;
const INCOMPLETE_TRUNCATED_MODIFIER_RE = /[的得地](?![吗呢吧呀啊嘛哦啦咯么了着过人车家书水饭钱门灯猫狗话事])[\u4e00-\u9fff]$/;
const INCOMPLETE_REQUEST_RE = /(?:给我|帮我|告诉我|[查找看问讲说放播]一下|打开一下)$/;
const INCOMPLETE_FRAME_RE =
  /(?:现在|目前|这里|这边|那边|之后|之前|方面|角度|情况|问题|逻辑|原则|阶段|层面|首先|其次|反过来|接下来呢?|当时|其中|相对|所|为|且|并|而)$/;
const NEW_CLAUSE_RE = /[,，、；;][^,，、；;。！？!?]{1,5}$/u;
const INCOMPLETE_WORD_RE =
  /(?:但是|不过|而且|所以|因为|如果|虽然|然而|然后|既然|只要|除非|哪怕|即使|不管|无论|不仅|不但|并且|同时|另外|此外|接着|于是|因此|总之|就是|那个|这个|我觉得|我想|比如说|例如|像是|或者|还是|还有|以及|关于|对于|针对|为了|通过|按照|根据|除了|相比|比起|其实|好像|似乎|大概|也许|可能|应该|需要|想要|打算|准备|正在|刚想|刚才|刚刚|一直|总是|经常|有点|有些|比较|非常|特别|是不是|能不能|要不要|怎么|什么|为什么|不是|没有|不要|不能|不会|不想|还没|已经|以为|发现|感觉|认为|希望|担心|记得|忘了|知道|明白|意思是|意思|在于|属于|导致|造成|影响|用来|摸了|说了|买了|看了|听了|写了|做了|去了|来了|给了|拿了|用了|开了|关了|发了|到了|出了|进了|找了|问了|讲了|但|的|得|地|叫|想|说|看|是|在|和|跟|与|把|被|将|给|让|向|往|朝|从|到|没|别|太|很|挺|更|最|也|还|又|再|就|都|才|只|仅|连)$/;
const EXPLICIT_QUESTION_END_RE = /(?:[？?]|吗|对吧|对不对|怎么样|怎么看|你说呢|你觉得呢)$/;
const LONG_HANDOFF_RE = /(?:帮我|请你)(?:查|总结|分析|解释)一下[吧！!]?$/;
const SHORT_COMMAND_RE = /^(?:现在几点了|[大小]声(?:一)?点|换一首|停一下)[！!]?$/;
const SHORT_COMPLETE_PUNCT_RE = /[？?！!]$/;
const SHORT_COMPLETE_PARTICLE_RE =
  /(?:吗|吧|呀|嘛|哦|啦|咯|好了|行了|算了|够了|懂了|知道了|明白了|没事了|可以了|不用了|结束了|完成了|谢谢|好的|可以|行|没事|拜拜|再见)$/;

function resolveTierThresholds({
  baseSilenceMs = DEFAULT_SILENCE_DURATION_MS,
  completeSilenceMs,
  longUtteranceSilenceMs,
  incompleteSilenceMs,
  longIncompleteSilenceMs,
} = {}) {
  const safeBase = Math.max(120, Math.floor(Number(baseSilenceMs) || DEFAULT_SILENCE_DURATION_MS));
  const scale = safeBase / DEFAULT_SILENCE_DURATION_MS;
  const parseExplicit = (val) => (val !== undefined && val !== null && val !== '' && Number.isFinite(Number(val)) ? Math.floor(Number(val)) : null);

  const rawComplete = parseExplicit(completeSilenceMs) ?? Math.round(DEFAULT_COMPLETE_SILENCE_MS * scale);
  const safeComplete = Math.max(120, Math.min(safeBase, rawComplete));

  const explicitLong = parseExplicit(longUtteranceSilenceMs);
  const rawLong = explicitLong ?? Math.round(DEFAULT_LONG_UTTERANCE_SILENCE_MS * scale);
  const safeLong = Math.max(safeBase, rawLong);

  const rawIncomplete = parseExplicit(incompleteSilenceMs) ?? Math.round(DEFAULT_INCOMPLETE_SILENCE_MS * scale);
  const safeIncomplete = Math.max(safeBase, rawIncomplete);

  const rawLongIncomplete = parseExplicit(longIncompleteSilenceMs) ?? Math.round(DEFAULT_LONG_INCOMPLETE_SILENCE_MS * scale);
  const safeLongIncomplete = Math.max(safeIncomplete, safeLong, rawLongIncomplete);
  const rawMonologue = explicitLong ?? Math.round(DEFAULT_MONOLOGUE_SILENCE_MS * scale);
  const safeMonologue = Math.min(safeLongIncomplete, Math.max(safeLong, rawMonologue));

  return { safeBase, safeComplete, safeLong, safeMonologue, safeIncomplete, safeLongIncomplete };
}

function isIncomplete(core) {
  return INCOMPLETE_PUNCT_RE.test(core)
    || (core.length >= 3 && INCOMPLETE_STUTTER_RE.test(core))
    || INCOMPLETE_FILLER_RE.test(core)
    || INCOMPLETE_ORDINAL_RE.test(core)
    || (INCOMPLETE_BARE_NUMERAL_RE.test(core) && !COMPLETE_NUMERAL_CONTEXT_RE.test(core))
    || INCOMPLETE_DETERMINER_RE.test(core)
    || (core.length >= 6 && INCOMPLETE_TRUNCATED_MODIFIER_RE.test(core))
    || INCOMPLETE_WORD_RE.test(core)
    || INCOMPLETE_FRAME_RE.test(core)
    || INCOMPLETE_REQUEST_RE.test(core)
    || NEW_CLAUSE_RE.test(core);
}

// A completed request can still be interrupted, but must not seed another merge.
export function isCompleteLongRequest(text) {
  const core = String(text || '').replace(/\s+/g, '').replace(/。+$/, '');
  return LONG_HANDOFF_RE.test(core)
    || (core.length >= 35 && (EXPLICIT_QUESTION_END_RE.test(core) || !isIncomplete(core)));
}

// Normalize once, before storing a prefix: cumulative partials must still start
// with the exact saved prefix when the user continues more than once.
export function prepareContinuationPrefix(text) {
  const prefix = String(text || '').trim();
  const core = prefix.replace(/。+$/, '').trimEnd();
  return core !== prefix && !SHORT_COMPLETE_ACK_RE.test(core) && isIncomplete(core) ? core : prefix;
}

/**
 * Join a previously captured utterance prefix with a rescued continuation segment cleanly.
 */
export function joinContinuationTranscript(prefix, suffix) {
  const p = String(prefix || '').trim();
  const s = String(suffix || '').trim();
  if (!p) return s;
  if (!s) return p;
  if (/[A-Za-z0-9]$/.test(p) && /^[A-Za-z0-9]/.test(s)) {
    return `${p} ${s}`;
  }
  return `${p}${s}`;
}

/**
 * Compute dynamic VAD silence threshold from the live streaming ASR partial transcript and speech duration.
 * - Short self-contained queries/commands fast-cut to keep turn latency crisp.
 * - Multi-clause / long utterances get widened breathing room so inter-sentence pauses are not cut off.
 * - Incomplete/dangling clauses, fillers, bare numerals, or mid-word cutoffs wait significantly longer.
 */
export function computeSemanticSilenceMs(partialText, options = {}) {
  return semanticSilenceMs(partialText, resolveTierThresholds(options), options.speechDurationMs, options.continuationMode);
}

function semanticSilenceMs(partialText, thresholds, speechDurationMs, continuationMode) {
  const { safeBase, safeComplete, safeLong, safeMonologue, safeIncomplete, safeLongIncomplete } = thresholds;
  // server_vad can add a period at a breath. Count nonempty clauses, not punctuation.
  const core = String(partialText || '').replace(/\s+/g, '').replace(/。+$/, '');
  const clauseCount = core.match(/[^，,、；;。！？!?]+/g)?.length || 0;
  const isMonologue = Number(speechDurationMs) >= MONOLOGUE_SPEECH_MS
    || core.length >= MONOLOGUE_MIN_CHARS
    || clauseCount >= 4;
  const isLong = isMonologue || Boolean(continuationMode)
    || Number(speechDurationMs) >= LONG_UTTERANCE_SPEECH_MS
    || core.length >= LONG_UTTERANCE_MIN_CHARS
    || clauseCount >= 2;
  const short = !isLong && core.length <= SHORT_COMPLETE_MAX_CHARS;
  if (EXPLICIT_QUESTION_END_RE.test(core) || SHORT_COMPLETE_ACK_RE.test(core) || SHORT_COMMAND_RE.test(core)) {
    return short ? safeComplete : safeBase;
  }
  if (isLong && LONG_HANDOFF_RE.test(core)) return safeBase;
  if (isIncomplete(core)) return isLong ? safeLongIncomplete : safeIncomplete;
  if (short && (SHORT_COMPLETE_PUNCT_RE.test(core) || (core.length >= 2 && SHORT_COMPLETE_PARTICLE_RE.test(core)))) {
    return safeComplete;
  }
  if (isMonologue) return safeMonologue;
  return isLong ? safeLong : safeBase;
}

/**
 * Server-side VAD / end-of-speech detector for xiaozhi-esp32 `mode: "auto"` continuous Opus streams.
 */
export function createAutoListenVad({
  device,
  onSpeechEnd,
  onSpeechStart = null,
  onNoSpeech = null,
  onWindowMetrics = null,
  getPartialTranscript = null,
  getPartialUpdatedAt = null,
  audioCodec = null,
  speechDetector = null,
  detectorResetMs = 0,
  onDetectorReset = null,
  preprocessPcm16 = null,
  speechRmsThreshold = DEFAULT_SPEECH_RMS_THRESHOLD,
  getWindowRmsThreshold = null,
  confirmSpeechStart = null,
  enforceMinRmsWithNeuralVad = false,
  strictSpeech = false,
  preRollFrames = DEFAULT_PRE_ROLL_FRAMES,
  keepListeningOnNoSpeech = false,
  dtxMaxBytes = 8,
  fallbackSpeechBytes = 24,
  windowFrames = 5,
  silenceDurationMs = DEFAULT_SILENCE_DURATION_MS,
  completeSilenceMs,
  longUtteranceSilenceMs,
  incompleteSilenceMs,
  longIncompleteSilenceMs,
  partialGraceMs = DEFAULT_PARTIAL_GRACE_MS,
  initialSpeechDurationMs = 0,
  initialSpeechDetected = false,
  initialCheckedIndex = 0,
  continuationMode = false,
  minSpeechFrames = 2,
  inactivityTimeoutMs = DEFAULT_INACTIVITY_TIMEOUT_MS,
  noSpeechTimeoutMs = 8000,
  maxUtteranceMs = DEFAULT_MAX_UTTERANCE_MS,
  nowImpl = Date.now,
  logger = console,
} = {}) {
  const safeWindowFrames = Math.max(1, Math.floor(Number(windowFrames) || 5));
  const safeMinSpeechFrames = Math.max(1, Math.floor(Number(minSpeechFrames) || 2));
  const thresholds = resolveTierThresholds({
    baseSilenceMs: silenceDurationMs,
    completeSilenceMs,
    longUtteranceSilenceMs,
    incompleteSilenceMs,
    longIncompleteSilenceMs,
  });
  const safeSilenceMs = thresholds.safeBase;
  const parsedPartialGrace = Number(partialGraceMs);
  const safePartialGraceMs = Number.isFinite(parsedPartialGrace) && parsedPartialGrace >= 0
    ? Math.floor(parsedPartialGrace)
    : DEFAULT_PARTIAL_GRACE_MS;
  const safeInitialSpeechMs = Math.max(0, Math.floor(Number(initialSpeechDurationMs) || 0));
  const safeInactivityMs = Math.max(200, Math.floor(Number(inactivityTimeoutMs) || DEFAULT_INACTIVITY_TIMEOUT_MS));
  const safeNoSpeechMs = Math.max(500, Math.floor(Number(noSpeechTimeoutMs) || 8000));
  const safeMaxUtteranceMs = Math.max(1000, Math.floor(Number(maxUtteranceMs) || DEFAULT_MAX_UTTERANCE_MS));
  const baseRmsThreshold = Math.max(1, Number(speechRmsThreshold) || DEFAULT_SPEECH_RMS_THRESHOLD);
  let safeRmsThreshold = baseRmsThreshold;
  const parsedPreRoll = Number(preRollFrames);
  const safePreRollFrames = Number.isFinite(parsedPreRoll) && parsedPreRoll >= 0
    ? Math.floor(parsedPreRoll)
    : DEFAULT_PRE_ROLL_FRAMES;
  const keepAliveOnNoSpeech = keepListeningOnNoSpeech === false
    ? false
    : Boolean(keepListeningOnNoSpeech || typeof onNoSpeech === 'function');
  const safeDtxMaxBytes = Math.max(0, Math.floor(Number(dtxMaxBytes) || 8));
  const safeFallbackSpeechBytes = Math.max(1, Math.floor(Number(fallbackSpeechBytes) || 24));

  let active = false;
  let ended = false;
  let speechDetected = false;
  let speechFrames = 0;
  let firstSpeechChunk = null;
  let speechAudioMs = safeInitialSpeechMs;
  let silenceMs = 0;
  let lastResolvedSilenceMs = safeSilenceMs;
  let checkedIndex = 0;
  let evaluating = false;
  let pendingEval = false;
  let inactivityTimer = null;
  let noSpeechTimer = null;
  let maxUtteranceTimer = null;
  let detectorMs = 0;
  const detectorTail = [];

  function clearTimers() {
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
    if (noSpeechTimer) {
      clearTimeout(noSpeechTimer);
      noSpeechTimer = null;
    }
    if (maxUtteranceTimer) {
      clearTimeout(maxUtteranceTimer);
      maxUtteranceTimer = null;
    }
  }

  function stop() {
    active = false;
    pendingEval = false;
    detectorTail.length = 0;
    clearTimers();
    try {
      if (typeof speechDetector?.release === 'function') speechDetector.release();
      else speechDetector?.reset?.();
    } catch { /* ignore */ }
  }

  function triggerEnd(reason) {
    if (!active || ended) return;
    ended = true;
    const meta = {
      silenceThresholdMs: lastResolvedSilenceMs,
      speechDurationMs: speechAudioMs,
      silenceMs,
    };
    stop();
    if (typeof onSpeechEnd === 'function') {
      onSpeechEnd(reason, meta);
    }
  }

  function trimPreRoll() {
    const chunks = Array.isArray(device?.audioChunks) ? device.audioChunks : null;
    if (!chunks || evaluating || chunks.length <= safePreRollFrames) {
      return { trimmedFrames: 0, remainingFrames: chunks ? chunks.length : 0 };
    }
    // Only classified idle frames are disposable. Neither queued future
    // windows nor the candidate awaiting confirmation count as pre-roll.
    const maxDrop = checkedIndex - speechFrames - safePreRollFrames;
    if (maxDrop <= 0) {
      return { trimmedFrames: 0, remainingFrames: chunks.length };
    }
    const removed = chunks.splice(0, maxDrop);
    checkedIndex = Math.max(0, checkedIndex - removed.length);
    if (typeof device.audioBytes === 'number') {
      const removedBytes = removed.reduce((sum, chunk) => sum + (chunk?.length || 0), 0);
      device.audioBytes = Math.max(0, device.audioBytes - removedBytes);
    }
    return { trimmedFrames: removed.length, remainingFrames: chunks.length };
  }

  function scheduleNoSpeechTimer() {
    if (noSpeechTimer) clearTimeout(noSpeechTimer);
    noSpeechTimer = setTimeout(() => {
      if (!active || ended || speechDetected) return;
      handleNoSpeech();
    }, safeNoSpeechMs);
    noSpeechTimer.unref?.();
  }

  function scheduleMaxUtteranceTimer() {
    if (maxUtteranceTimer) clearTimeout(maxUtteranceTimer);
    maxUtteranceTimer = setTimeout(() => {
      if (active && !ended) {
        triggerEnd('max_duration');
      }
    }, safeMaxUtteranceMs);
    maxUtteranceTimer.unref?.();
  }

  function handleNoSpeech() {
    if (!active || ended || speechDetected) return;
    if (keepAliveOnNoSpeech) {
      const { trimmedFrames, remainingFrames } = trimPreRoll();
      if (typeof onNoSpeech === 'function') {
        onNoSpeech({ reason: 'no_speech', trimmedFrames, remainingFrames });
      }
      if (active && !ended && !speechDetected) {
        scheduleNoSpeechTimer();
      }
      return;
    }
    triggerEnd('no_speech');
  }

  function resolveSilenceThresholdMs() {
    let partial = '';
    if (typeof getPartialTranscript === 'function') {
      try {
        partial = getPartialTranscript() || '';
      } catch {
        partial = '';
      }
    }
    const resolved = semanticSilenceMs(partial, thresholds, speechAudioMs, continuationMode);
    lastResolvedSilenceMs = resolved;
    return resolved;
  }

  function isPartialRecentlyUpdated() {
    if (safePartialGraceMs <= 0 || typeof getPartialUpdatedAt !== 'function') return false;
    try {
      const updatedAt = Number(getPartialUpdatedAt()) || 0;
      if (updatedAt <= 0) return false;
      const age = nowImpl() - updatedAt;
      return age >= 0 && age < safePartialGraceMs;
    } catch {
      return false;
    }
  }

  function resetInactivityTimer(elapsedMs = 0) {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    const waitMs = speechDetected
      ? Math.max(safeInactivityMs, resolveSilenceThresholdMs() + 300)
      : safeInactivityMs;
    inactivityTimer = setTimeout(() => {
      if (!active || ended) return;
      // A late partial or the last async decode can raise the tier after the final frame.
      if (speechDetected && resolveSilenceThresholdMs() + 300 > waitMs) {
        resetInactivityTimer(waitMs);
        return;
      }
      const chunkCount = Array.isArray(device?.audioChunks) ? device.audioChunks.length : 0;
      if (speechDetected || (checkedIndex === 0 && chunkCount >= safeMinSpeechFrames)) {
        triggerEnd('inactivity');
      } else {
        handleNoSpeech();
      }
    }, waitMs - elapsedMs);
    inactivityTimer.unref?.();
  }

  function classifyPcm16(rawPcm, fallbackMethod) {
    const sampleRate = device?.audioSampleRate || 16000;
    const pcm = typeof preprocessPcm16 === 'function'
      ? (preprocessPcm16(rawPcm, { sampleRate }) || rawPcm)
      : rawPcm;
    const rms = computePcm16Rms(pcm);
    if (speechDetector && typeof speechDetector.acceptPcm16 === 'function') {
      try {
        const res = speechDetector.acceptPcm16(pcm);
        if (res && typeof res.isSpeech === 'boolean') {
          const rmsPass = !enforceMinRmsWithNeuralVad || rms >= safeRmsThreshold;
          const neuralAny = typeof res.anySpeech === 'boolean' ? res.anySpeech : res.isSpeech;
          if (detectorResetMs > 0 && typeof speechDetector.reset === 'function') {
            detectorMs += pcm.length * 500 / sampleRate;
            // Preserve Silero's onset context even when the first syllable has
            // not yet passed its internal minimum-duration test at rotation.
            detectorTail.push(pcm);
            if (detectorTail.length > 4) detectorTail.shift();
            if (detectorMs >= detectorResetMs && !speechDetected && !speechFrames && !(rmsPass && neuralAny)) {
              speechDetector.reset();
              const tail = Buffer.concat(detectorTail);
              speechDetector.acceptPcm16(tail);
              detectorMs = tail.length * 500 / sampleRate;
              onDetectorReset?.();
            }
          }
          return {
            isSpeech: rmsPass && res.isSpeech,
            anySpeech: rmsPass && neuralAny,
            trailingSilenceMs: typeof res.trailingSilenceMs === 'number' && Number.isFinite(res.trailingSilenceMs)
              ? res.trailingSilenceMs
              : null,
            rms,
            method: speechDetector.backend || 'silero-onnx',
          };
        }
      } catch (err) {
        logger?.warn?.(`[stackchan-gateway] neural VAD failed: ${err?.message || err}`);
      }
      if (strictSpeech) return { isSpeech: false, anySpeech: false, rms, method: 'neural_unavailable' };
    }
    const speech = rms >= safeRmsThreshold;
    return { isSpeech: speech, anySpeech: speech, trailingSilenceMs: null, rms, method: fallbackMethod };
  }

  async function classifyWindow(windowChunks) {
    if (device?.audioFormat === 'opus') {
      const allDtx = windowChunks.every((pkt) => pkt.length <= safeDtxMaxBytes);
      if (allDtx) {
        return { isSpeech: false, anySpeech: false, trailingSilenceMs: null, rms: 0, method: 'dtx' };
      }
      const decode = audioCodec?.decodeOpusToPcm16 || transcodeOpusPacketsToPcm16;
      try {
        const pcm = await decode(windowChunks, {
          sampleRate: device.audioSampleRate || 16000,
          channels: device.audioChannels || 1,
          frameDurationMs: device.audioFrameDurationMs || 60,
        });
        if (!active || ended) return {};
        return classifyPcm16(pcm, 'rms');
      } catch (err) {
        logger?.warn?.(`[stackchan-gateway] VAD Opus decode failed: ${err?.message || err}`);
        if (strictSpeech) return { isSpeech: false, anySpeech: false, rms: null, method: 'decode_failed' };
        const totalBytes = windowChunks.reduce((sum, pkt) => sum + pkt.length, 0);
        const avgBytes = totalBytes / windowChunks.length;
        const speech = avgBytes >= safeFallbackSpeechBytes;
        return { isSpeech: speech, anySpeech: speech, trailingSilenceMs: null, rms: null, method: 'size_fallback' };
      }
    }

    const pcm = Buffer.concat(windowChunks);
    return classifyPcm16(pcm, 'pcm_rms');
  }

  async function evaluateWindow() {
    if (!active || ended || evaluating) {
      if (active && !ended) pendingEval = true;
      return;
    }
    const chunks = Array.isArray(device?.audioChunks) ? device.audioChunks : [];
    const available = chunks.length - checkedIndex;
    if (available < safeWindowFrames) return;

    evaluating = true;
    pendingEval = false;
    const windowEnd = strictSpeech ? checkedIndex + safeWindowFrames : chunks.length;
    const windowChunks = chunks.slice(checkedIndex, windowEnd);
    checkedIndex = windowEnd;

    try {
      if (getWindowRmsThreshold) {
        safeRmsThreshold = Math.max(baseRmsThreshold, getWindowRmsThreshold(windowChunks[0], windowChunks.at(-1)));
      }
      const { isSpeech, anySpeech, trailingSilenceMs, rms, method } = await classifyWindow(windowChunks);
      if (!active || ended) return;

      const hasWindowSpeech = strictSpeech ? isSpeech : (typeof anySpeech === 'boolean' ? anySpeech : isSpeech);
      if (typeof onWindowMetrics === 'function') {
        onWindowMetrics({ rms, isSpeech: hasWindowSpeech, method, threshold: safeRmsThreshold });
      }

      const frameMs = Math.max(10, Number(device?.audioFrameDurationMs) || 60);
      const windowMs = windowChunks.length * frameMs;

      if (hasWindowSpeech) {
        if (!speechFrames) firstSpeechChunk = windowChunks[0];
        speechFrames += windowChunks.length;
        speechAudioMs += windowMs;
        if (!speechDetected && speechFrames >= safeMinSpeechFrames && (!confirmSpeechStart || confirmSpeechStart(speechFrames))) {
          speechDetected = true;
          if (noSpeechTimer) {
            clearTimeout(noSpeechTimer);
            noSpeechTimer = null;
          }
          scheduleMaxUtteranceTimer();
          if (typeof onSpeechStart === 'function') {
            try { onSpeechStart({ speechFrames, speechDurationMs: speechAudioMs, firstSpeechChunk }); } catch (err) {
              logger?.warn?.(`[stackchan-gateway] VAD speech-start handler failed: ${err?.message || err}`);
            }
          }
        }
        if (isSpeech) {
          silenceMs = 0;
        } else {
          // Speech ended partway through this window: count only the exact trailing silence sub-frames.
          silenceMs = typeof trailingSilenceMs === 'number' && trailingSilenceMs >= 0
            ? trailingSilenceMs
            : 0;
          if (speechDetected && silenceMs >= resolveSilenceThresholdMs() && (!isPartialRecentlyUpdated() || silenceMs >= thresholds.safeLongIncomplete)) {
            triggerEnd('silence');
            return;
          }
        }
      } else if (speechDetected) {
        silenceMs += windowMs;
        const thresholdMs = resolveSilenceThresholdMs();
        if (silenceMs >= thresholdMs) {
          if (!isPartialRecentlyUpdated() || silenceMs >= thresholds.safeLongIncomplete) {
            triggerEnd('silence');
            return;
          }
        }
      } else {
        speechFrames = 0;
        firstSpeechChunk = null;
      }
    } finally {
      evaluating = false;
      if (active && !ended && !speechDetected && keepAliveOnNoSpeech) {
        trimPreRoll();
      }
      if (active && !ended && (pendingEval || strictSpeech)) {
        pendingEval = false;
        const nextChunks = Array.isArray(device?.audioChunks) ? device.audioChunks : [];
        if (nextChunks.length - checkedIndex >= safeWindowFrames) {
          void evaluateWindow();
        }
      }
    }
  }

  function start() {
    active = false;
    pendingEval = false;
    clearTimers();
    try { speechDetector?.reset?.(); } catch { /* ignore */ }
    active = true;
    ended = false;
    detectorMs = 0;
    detectorTail.length = 0;
    speechDetected = Boolean(initialSpeechDetected);
    speechFrames = speechDetected ? safeMinSpeechFrames : 0;
    firstSpeechChunk = null;
    speechAudioMs = safeInitialSpeechMs;
    silenceMs = 0;
    lastResolvedSilenceMs = safeSilenceMs;
    const chunkLen = Array.isArray(device?.audioChunks) ? device.audioChunks.length : 0;
    const parsedChecked = Number(initialCheckedIndex);
    checkedIndex = Number.isFinite(parsedChecked) && parsedChecked >= 0
      ? Math.min(chunkLen, Math.floor(parsedChecked))
      : 0;
    evaluating = false;
    pendingEval = false;

    if (speechDetected) {
      scheduleMaxUtteranceTimer();
      resetInactivityTimer();
    } else {
      scheduleNoSpeechTimer();
    }
  }

  function onFrame() {
    if (!active || ended) return;
    resetInactivityTimer();
    const chunks = Array.isArray(device?.audioChunks) ? device.audioChunks : [];
    if (chunks.length - checkedIndex >= safeWindowFrames) {
      void evaluateWindow();
    }
  }

  return {
    start,
    stop,
    onFrame,
    isActive: () => active,
    hasSpeech: () => speechDetected,
  };
}
