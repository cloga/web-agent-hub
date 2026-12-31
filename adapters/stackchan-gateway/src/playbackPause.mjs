export const PREFETCH_AHEAD = 2;
const SAMPLE_LIMIT = 12;
const STALL_MS = 150;
const SUPPRESSION_REASONS = new Set(['', 'tool', 'epoch_reset', 'missed_prefix', 'no_delta']);
export const PAUSE_SERIES = ['preTtsWaitMs', 'ttsSentenceFirstMaxMs', 'ttsMaxInterSentenceGapMs'];

export function startSentencePreparation(prepare, sentence) {
  const job = { startedAt: Date.now(), readyAt: null, hasAudio: false, promise: null };
  job.promise = prepare(sentence).then((result) => {
    job.readyAt = Date.now();
    job.hasAudio = Boolean(result.audio?.length);
    return result;
  });
  return job;
}

export function createSentencePreparationWindow(items, prepare, canPrepare, onPrefetch) {
  const jobs = new Map();
  return {
    jobs,
    fill(first, end, current) {
      for (let idx = first; idx < Math.min(items.length, end) && canPrepare(); idx += 1) {
        if (jobs.has(idx)) continue;
        jobs.set(idx, startSentencePreparation(prepare, items[idx]));
        if (idx > current) onPrefetch();
      }
    },
  };
}

export function createPlaybackPauseTracker(pacer) {
  const sentenceFirstWaitMs = [];
  const interSentenceGapsMs = [];
  let lastHorizon = null, lastUnderruns = 0, boundaryRefills = 0;
  let firstMax = null, gapMax = null, gapTotal = null, synthMax = null, llmMax = null;

  function startChunk(enqueuedAt) {
    const packetsBefore = pacer.totalSent;
    let firstAt = null;
    return {
      firstPacket(at, startedAt, readyAt = at) {
        firstAt = at;
        const wait = Math.max(0, at - startedAt);
        if (sentenceFirstWaitMs.length < SAMPLE_LIMIT) sentenceFirstWaitMs.push(wait);
        firstMax = Math.max(firstMax ?? 0, wait);
        if (lastHorizon === null) return;
        const gap = Math.max(0, at - lastHorizon);
        const llm = Math.min(gap, Math.max(0, enqueuedAt - lastHorizon));
        const synth = Math.min(gap - llm, Math.max(0, readyAt - Math.max(lastHorizon, enqueuedAt)));
        if (interSentenceGapsMs.length < SAMPLE_LIMIT) interSentenceGapsMs.push(gap);
        gapMax = Math.max(gapMax ?? 0, gap);
        gapTotal = (gapTotal ?? 0) + gap;
        llmMax = Math.max(llmMax ?? 0, llm);
        synthMax = Math.max(synthMax ?? 0, synth);
        // The pacer also re-buffers on known sentence boundaries. Attribute those
        // to the measured boundary gap, not to a second in-chunk underrun.
        if (pacer.getStats().underruns > lastUnderruns) boundaryRefills += 1;
      },
      end() {
        if (firstAt === null) return;
        lastHorizon = pacer.totalSent > packetsBefore ? pacer.getPlayoutHorizonMs() : null;
        lastUnderruns = pacer.getStats().underruns;
      },
    };
  }

  return {
    startChunk,
    getMetrics: () => ({
      sentenceFirstWaitMs, interSentenceGapsMs,
      ttsSentenceFirstMaxMs: firstMax,
      ttsMaxInterSentenceGapMs: gapMax, ttsTotalInterSentenceGapMs: gapTotal,
      interSentenceSynthWaitMaxMs: synthMax, interSentenceLlmWaitMaxMs: llmMax,
      ttsUnderruns: Math.max(0, pacer.getStats().underruns - boundaryRefills),
    }),
  };
}

export function mergePlaybackPauseMetrics(early, final) {
  const max = (key) => early[key] == null ? final[key] : final[key] == null ? early[key] : Math.max(early[key], final[key]);
  const sum = (key) => early[key] == null && final[key] == null ? null : (early[key] ?? 0) + (final[key] ?? 0);
  return {
    firstAudioAt: early.firstAudioAt ?? final.firstAudioAt ?? null,
    sentenceFirstWaitMs: [...early.sentenceFirstWaitMs, ...(final.sentenceFirstWaitMs ?? [])].slice(0, SAMPLE_LIMIT),
    interSentenceGapsMs: [...early.interSentenceGapsMs, ...(final.interSentenceGapsMs ?? [])].slice(0, SAMPLE_LIMIT),
    ttsSentenceFirstMaxMs: max('ttsSentenceFirstMaxMs'),
    ttsMaxInterSentenceGapMs: max('ttsMaxInterSentenceGapMs'),
    ttsMaxGapMs: max('ttsMaxGapMs'),
    interSentenceSynthWaitMaxMs: max('interSentenceSynthWaitMaxMs'),
    interSentenceLlmWaitMaxMs: max('interSentenceLlmWaitMaxMs'),
    ttsTotalInterSentenceGapMs: sum('ttsTotalInterSentenceGapMs'),
    ttsUnderruns: sum('ttsUnderruns'),
    ttsPrefetchCount: sum('ttsPrefetchCount'),
    ttsPrefetchHits: sum('ttsPrefetchHits'),
  };
}

function classifyPause(raw) {
  const tool = raw.streamSuppressedByTool === true || (raw.streamed === false && raw.toolCalls > 0);
  const llm = raw.interSentenceLlmWaitMaxMs >= STALL_MS;
  const synth = raw.interSentenceSynthWaitMaxMs >= STALL_MS
    || (raw.ttsMaxInterSentenceGapMs >= STALL_MS && !llm);
  const underrun = raw.ttsUnderruns > 0;
  if ((tool || raw.streamed === false || llm) && (synth || underrun)) return 'mixed';
  if (underrun) return 'playback_underrun';
  if (synth) return 'playback_synth_gap';
  if (tool) return 'gen_wait_tool';
  if (raw.streamed === false || llm || raw.streamSuppressed === true) return 'gen_wait_llm';
  return 'smooth';
}

export function normalizePlaybackPause(raw) {
  const metrics = {};
  const number = (value, max) => typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(max, Math.round(value)) : null;
  for (const key of [...PAUSE_SERIES, 'fallbackSynthWaitMs', 'ttsTotalInterSentenceGapMs', 'interSentenceSynthWaitMaxMs', 'interSentenceLlmWaitMaxMs']) {
    const value = number(raw[key], 3_600_000);
    if (value !== null) metrics[key] = value;
  }
  for (const key of ['ttsPrefetchCount', 'ttsPrefetchHits', 'streamSuppressCount', 'streamToolSuppressCount']) {
    const value = number(raw[key], 10_000);
    if (value !== null) metrics[key] = value;
  }
  for (const key of ['sentenceFirstWaitMs', 'interSentenceGapsMs']) {
    if (Array.isArray(raw[key])) metrics[key] = raw[key].slice(0, SAMPLE_LIMIT).map((v) => number(v, 3_600_000)).filter((v) => v !== null);
  }
  for (const key of ['streamSuppressed', 'streamSuppressedByTool']) {
    if (typeof raw[key] === 'boolean') metrics[key] = raw[key];
  }
  if (SUPPRESSION_REASONS.has(raw.streamSuppressReason)) metrics.streamSuppressReason = raw.streamSuppressReason;
  if (Object.keys(metrics).length && raw.ok && (raw.sentPackets > 0 || metrics.preTtsWaitMs !== undefined)) {
    metrics.pauseDiagnosis = classifyPause({ ...metrics, streamed: Boolean(raw.streamed), toolCalls: raw.toolCalls, ttsUnderruns: raw.ttsUnderruns });
  }
  return metrics;
}

export function summarizePlaybackPause(entries) {
  const pauseBreakdown = {};
  let streamSuppressedCount = 0, streamSuppressedByToolCount = 0, streamSuppressCount = 0, playbackStallCount = 0;
  let ttsPrefetchCount = 0, ttsPrefetchHits = 0, streamToolSuppressCount = 0, ttsUnderrunsTotal = 0;
  for (const item of entries) {
    if (item.streamSuppressed === true) streamSuppressedCount += 1;
    if (item.streamSuppressedByTool === true) streamSuppressedByToolCount += 1;
    streamSuppressCount += item.streamSuppressCount ?? 0;
    streamToolSuppressCount += item.streamToolSuppressCount ?? 0;
    ttsUnderrunsTotal += item.ttsUnderruns ?? 0;
    ttsPrefetchCount += item.ttsPrefetchCount ?? 0;
    ttsPrefetchHits += item.ttsPrefetchHits ?? 0;
    if (item.pauseDiagnosis) {
      pauseBreakdown[item.pauseDiagnosis] = (pauseBreakdown[item.pauseDiagnosis] ?? 0) + 1;
      if (item.pauseDiagnosis === 'mixed' || item.pauseDiagnosis.startsWith('playback_')) playbackStallCount += 1;
    }
  }
  return { streamSuppressedCount, streamSuppressedByToolCount, streamSuppressCount, streamToolSuppressCount, ttsUnderrunsTotal, playbackStallCount, ttsPrefetchCount, ttsPrefetchHits, pauseBreakdown };
}
