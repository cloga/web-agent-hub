import { isWavBuffer } from './audioCodec.mjs';
import {
  dotCosine, l2Norm, MIN_REAL_SPEECH_DURATION_MS, resolveEffectiveMinScore, scoreProfilePrototypes,
} from './voiceprintAdaptive.mjs';

export const MAX_VOICEPRINT_AUDIO_MS = 12_000;
export const MAX_TURN_VOICEPRINT_AUDIO_MS = 45_000;
export const MAX_DIARIZATION_SEGMENTS = 8;
export const SHORT_VOICEPRINT_TURN_MS = 1800;
const FRAME_MS = 30;
const PAUSE_MS = 270;
const MIN_VOICED_MS = 540;
const WINDOW_MS = 1600;
const WINDOW_STEP_MS = 900;
const MIN_SEGMENT_SIMILARITY = 0.25;
const MIN_ENROLLMENT_SIMILARITY = 0.35;
const MAX_MULTI_SEGMENT_SCORE_LIFT = 0.10;

function readPcm(audio, rate) {
  const raw = Buffer.isBuffer(audio) ? audio : audio instanceof Uint8Array ? Buffer.from(audio) : Buffer.alloc(0);
  const sampleRate = Math.max(8000, Math.min(48000, Math.round(Number(rate) || 16000)));
  if (!isWavBuffer(raw)) return { pcm: raw, sampleRate, channels: 1, original: audio };
  let format = null;
  for (let at = 12; at + 8 <= raw.length;) {
    const type = raw.toString('ascii', at, at + 4);
    const size = raw.readUInt32LE(at + 4);
    const start = at + 8;
    if (type === 'fmt ' && size >= 16 && start + 16 <= raw.length) {
      const channels = raw.readUInt16LE(start + 2);
      const wavRate = raw.readUInt32LE(start + 4);
      if (raw.readUInt16LE(start) === 1 && raw.readUInt16LE(start + 14) === 16
        && (channels === 1 || channels === 2) && wavRate >= 8000 && wavRate <= 48000) {
        format = { sampleRate: wavRate, channels };
      }
    } else if (type === 'data' && format) {
      const pcm = raw.subarray(start, Math.min(start + size, raw.length));
      return { ...format, pcm, original: start === 44 && start + size === raw.length ? audio : null };
    }
    at = start + size + (size % 2);
  }
  return { pcm: Buffer.alloc(0), sampleRate, channels: 1, original: null };
}

function frameEnergy(pcm, start, end, frameBytes) {
  let sum = 0;
  for (let i = start; i < end; i += frameBytes) {
    const a = pcm.readInt16LE(i);
    const b = frameBytes === 4 ? pcm.readInt16LE(i + 2) : a;
    sum += (a * a + b * b) / 2;
  }
  return Math.sqrt(sum * frameBytes / (end - start));
}

function voicedRegions(pcm, sampleRate, frameBytes, minRms, durationMs, utterances) {
  const toByte = (ms) => Math.round(ms * sampleRate / 1000) * frameBytes;
  const active = [];
  for (let start = 0; start < durationMs; start += FRAME_MS) {
    const end = Math.min(start + FRAME_MS, durationMs);
    if (toByte(end) > toByte(start) && frameEnergy(pcm, toByte(start), toByte(end), frameBytes) >= minRms) {
      active.push({ start, end });
    }
  }
  if (!active.length) return [];
  const spans = [{ start: active[0].start, end: active[0].end }];
  for (const frame of active.slice(1)) {
    const last = spans.at(-1);
    if (frame.start - last.end >= PAUSE_MS) spans.push({ ...frame });
    else last.end = frame.end;
  }

  const speechMs = (start, end) => active.reduce((sum, frame) =>
    sum + Math.max(0, Math.min(end, frame.end) - Math.max(start, frame.start)), 0);
  const marks = Array.isArray(utterances) ? utterances.slice(0, 64)
    .filter((u) => Number.isFinite(u?.startMs) && Number.isFinite(u?.endMs)
      && u.startMs >= 0 && u.endMs - u.startMs >= MIN_VOICED_MS)
    .sort((a, b) => a.startMs - b.startMs)
    .flatMap((u, i, sorted) => i > 0 && u.startMs >= sorted[i - 1].endMs ? [Math.round(u.startMs)] : []) : [];
  return spans.flatMap(({ start, end }) => {
    const regions = [];
    for (const mark of marks) {
      if (mark <= start || mark >= end || speechMs(start, mark) < MIN_VOICED_MS || speechMs(mark, end) < MIN_VOICED_MS) continue;
      regions.push({ start, end: mark });
      start = mark;
    }
    if (speechMs(start, end) >= MIN_VOICED_MS) regions.push({ start, end });
    return regions;
  });
}

function mergeClosestRegions(regions) {
  const merged = regions.slice();
  while (merged.length > MAX_DIARIZATION_SEGMENTS) {
    let best = 0, minGap = Infinity, minSpan = Infinity;
    for (let i = 0; i < merged.length - 1; i++) {
      const gap = merged[i + 1].start - merged[i].end;
      const span = merged[i + 1].end - merged[i].start;
      if (gap < minGap || (gap === minGap && span < minSpan)) {
        best = i;
        minGap = gap;
        minSpan = span;
      }
    }
    merged.splice(best, 2, { start: merged[best].start, end: merged[best + 1].end });
  }
  return merged;
}

function planWindows(regions, splitAt, { enrollment, durationMs }) {
  const complete = !enrollment || regions.length <= MAX_DIARIZATION_SEGMENTS;
  const selected = complete ? mergeClosestRegions(regions) : Array.from({ length: MAX_DIARIZATION_SEGMENTS },
    (_, i) => regions[Math.round(i * (regions.length - 1) / (MAX_DIARIZATION_SEGMENTS - 1))]);
  const plans = selected.map(({ start, end }) => ({
    start, end, count: 1,
    max: end - start >= splitAt ? Math.max(2, Math.ceil((end - start - WINDOW_MS) / WINDOW_STEP_MS) + 1) : 1,
  }));
  for (let left = MAX_DIARIZATION_SEGMENTS - plans.length; left > 0; left--) {
    const next = plans.reduce((best, plan) => plan.count < plan.max
      && (!best || (plan.end - plan.start) / plan.count > (best.end - best.start) / best.count) ? plan : best, null);
    if (!next) break;
    next.count++;
  }

  const windows = plans.flatMap(({ start, end, count }, group) => {
    const width = Math.min(end - start, Math.max(WINDOW_MS, Math.ceil((end - start) / count)));
    const step = count === 1 ? 0 : (end - start - width) / (count - 1);
    return Array.from({ length: count }, (_, i) => {
      const from = Math.round(start + i * step);
      const to = from + width;
      return { from, to, startMs: from, endMs: to, group };
    });
  });
  // Score overlapping windows, but only report each part of the timeline once.
  for (let i = 1; i < windows.length; i++) {
    const prev = windows[i - 1], curr = windows[i];
    if (prev.group === curr.group && prev.to > curr.from) curr.startMs = prev.endMs = Math.round((prev.to + curr.from) / 2);
  }
  // A wide or merged embedding can hide a short second voice. Recheck the
  // original speech locally, without adding wire segments or counting time twice.
  const checks = [];
  if (!enrollment && windows.length > 1) {
    const longTurn = durationMs > MAX_DIARIZATION_SEGMENTS * WINDOW_MS;
    for (const { start, end } of regions) {
      const count = Math.ceil((end - start) / WINDOW_MS);
      const plan = plans.find((p) => p.start === start && p.end === end);
      if (plan && (plan.count >= count || (!longTurn && plan.max === 1))) continue;
      for (let i = 0; i < count; i++) {
        const from = Math.round(start + (end - start) * i / count);
        const to = Math.round(start + (end - start) * (i + 1) / count);
        checks.push({ from, to, startMs: from, endMs: to });
      }
    }
  }
  return { windows, checks, complete };
}

function monoSlice(pcm, sampleRate, frameBytes, from, to) {
  const slice = pcm.subarray(Math.round(from * sampleRate / 1000) * frameBytes, Math.round(to * sampleRate / 1000) * frameBytes);
  if (frameBytes === 2) return slice;
  const mono = Buffer.alloc(slice.length / 2);
  for (let i = 0; i < mono.length; i += 2) mono.writeInt16LE(Math.round((slice.readInt16LE(i * 2) + slice.readInt16LE(i * 2 + 2)) / 2), i);
  return mono;
}

export async function extractVoiceprintSegments(audio, { sampleRate, utterances, extract, minRms, enrollment = false }) {
  const { pcm, sampleRate: rate, channels, original } = readPcm(audio, sampleRate);
  const frameBytes = channels * 2;
  const totalMs = Math.floor(pcm.length / frameBytes) * 1000 / rate;
  const maxAudioMs = enrollment ? MAX_VOICEPRINT_AUDIO_MS : MAX_TURN_VOICEPRINT_AUDIO_MS;
  const durationMs = Math.round(Math.min(maxAudioMs, totalMs));
  const tooLong = totalMs > maxAudioMs;
  const splitAt = enrollment ? SHORT_VOICEPRINT_TURN_MS : 2600;
  const regions = durationMs >= 2 * MIN_VOICED_MS
    ? voicedRegions(pcm, rate, frameBytes, minRms, Math.min(durationMs, totalMs), utterances) : [];
  const { windows, checks, complete } = planWindows(regions, splitAt, { enrollment, durationMs });
  const whole = windows.length < 2;
  const analyze = async (window) => {
    const input = whole && original && channels === 1 && !tooLong
      ? original : monoSlice(pcm, rate, frameBytes, window.from, window.to);
    const extracted = await extract(input, rate);
    const vec = extracted?.ok && Array.isArray(extracted.embedding) ? l2Norm(extracted.embedding.map(Number)) : [];
    return {
      ...window, durationMs: window.endMs - window.startMs, analysisMs: window.to - window.from,
      embedding: vec.some(Boolean) ? vec : null, rms: Number(extracted?.rms) || 0, voicedFrames: Number(extracted?.voicedFrames) || 0,
    };
  };
  const samples = [], localChecks = [];
  const primary = whole ? [{ from: 0, to: durationMs, startMs: 0, endMs: durationMs, group: 0 }] : windows;
  for (const window of primary) samples.push(await analyze(window));
  for (const window of checks) localChecks.push(await analyze(window));
  return { durationMs, samples, localChecks, complete: complete && !tooLong, tooLong };
}

function scoreSample(sample, profiles, { minScore, minFloor, minRms, minMargin }) {
  let bestProfile = null, bestScore = -1, secondBestScore = -1;
  for (const profile of profiles) {
    if (!sample.embedding || profile.embedding.length !== sample.embedding.length) continue;
    const { score } = scoreProfilePrototypes(sample.embedding, profile);
    if (score > bestScore) {
      secondBestScore = bestScore;
      bestScore = score;
      bestProfile = profile;
    } else if (score > secondBestScore) secondBestScore = score;
  }
  const effectiveMinScore = resolveEffectiveMinScore(minScore, sample.analysisMs, { minFloor });
  const score = Math.max(0, bestScore);
  const margin = bestScore - secondBestScore;
  const above = Boolean(bestProfile) && score >= effectiveMinScore && sample.rms >= minRms;
  const ambiguous = above && (margin === 0 || margin < minMargin)
    && (secondBestScore >= effectiveMinScore || score < effectiveMinScore + 0.08);
  const matched = above && !ambiguous;
  return {
    ...sample, bestProfile, secondBestScore, margin, score, effectiveMinScore, matched,
    reason: ambiguous ? 'ambiguous_speaker' : matched ? 'matched' : sample.rms < minRms ? 'low_rms' : 'below_threshold',
  };
}

const roundScore = (score) => Number(score.toFixed(3));

function segmentDetail({ startMs, endMs, durationMs, matched, bestProfile, score, reason }) {
  return { startMs, endMs, durationMs, matched, speakerName: matched ? bestProfile.name : '', score: roundScore(score), reason };
}

function speakerDetails(segments) {
  const byId = new Map();
  for (const segment of segments) {
    if (!segment.matched) continue;
    const { bestProfile, score, durationMs, startMs, endMs } = segment;
    const speaker = byId.get(bestProfile.id) || { name: bestProfile.name, score: 0, durationMs: 0, segmentsCount: 0, startMs, endMs };
    speaker.score += score * Math.max(1, durationMs);
    speaker.durationMs += durationMs;
    speaker.segmentsCount++;
    speaker.endMs = endMs;
    byId.set(bestProfile.id, speaker);
  }
  return Array.from(byId.values(), (speaker) => ({
    ...speaker, score: roundScore(speaker.score / Math.max(1, speaker.durationMs)),
  }));
}

function hasDissimilarPair(samples, { skipSameMatched = false } = {}) {
  return samples.some((first, i) => first.embedding && samples.slice(i + 1).some((second) => {
    if (!second.embedding || first.embedding.length !== second.embedding.length) return false;
    if (skipSameMatched && first.matched && second.matched
      && first.bestProfile?.id && first.bestProfile.id === second.bestProfile?.id) return false;
    return dotCosine(first.embedding, second.embedding) < MIN_SEGMENT_SIMILARITY;
  }));
}

function isTransitionWindow(scored, index) {
  const mid = scored[index], before = scored[index - 1], after = scored[index + 1];
  return before?.matched && after?.matched && before.bestProfile.id !== after.bestProfile.id
    && before.group === mid.group && after.group === mid.group && before.to > mid.from && mid.to > after.from;
}

export function resolveVoiceprintTurn({ samples, localChecks = [], complete }, profiles, options) {
  const scored = samples.map((sample) => scoreSample(sample, profiles, options));
  const checks = localChecks.map((sample) => scoreSample(sample, profiles, options));
  const all = scored.concat(checks);
  const strongest = scored.reduce((a, b) => b.score > a.score ? b : a);
  const hits = scored.filter((sample) => sample.matched);
  const ambiguous = scored.find((sample, i) => sample.reason === 'ambiguous_speaker' && !isTransitionWindow(scored, i))
    || checks.find((sample) => sample.reason === 'ambiguous_speaker');
  const distinct = new Set(hits.map((sample) => sample.bestProfile.id)).size;
  const mixed = distinct < 2 && (hasDissimilarPair(all, { skipSameMatched: true })
    || checks.some((sample) => sample.matched && sample.bestProfile.id !== hits[0]?.bestProfile.id));
  const partial = hits.length > 0 && (!complete || checks.some((sample) => !sample.matched));
  const multiSpeaker = distinct > 1 && !ambiguous;
  const singleMatch = distinct === 1 && !ambiguous && !mixed && !partial;
  const representative = singleMatch ? hits.reduce((a, b) => b.score > a.score ? b : a)
    : ambiguous || (mixed ? all.reduce((a, b) => b.score < a.score ? b : a) : strongest);
  const sticky = !singleMatch && !multiSpeaker && !mixed && !ambiguous && complete && scored.length === 1
    && options.stickyFallback(representative);
  if (sticky) Object.assign(representative, { matched: true, reason: 'sticky_followup' });
  const matched = singleMatch || multiSpeaker || sticky;
  const speakers = speakerDetails(scored);
  const cleanMatch = singleMatch && hits.length === scored.length ? representative : null;
  // Use duration-weighted utterance score bounded above the weakest slice (including localChecks) to avoid p^N collapse and weak-segment injection.
  const totalWeight = scored.reduce((sum, s) => sum + Math.max(1, s.durationMs), 0);
  const weightedScore = scored.reduce((sum, s) => sum + s.score * Math.max(1, s.durationMs), 0) / Math.max(1, totalWeight);
  const minSegmentScore = Math.min(1, ...all.map((s) => s.score));
  const score = cleanMatch ? Math.min(1, weightedScore, minSegmentScore + MAX_MULTI_SEGMENT_SCORE_LIFT) : minSegmentScore;
  const secondBestScore = profiles.length > 1 ? Math.max(...all.map((s) => s.secondBestScore)) : null;
  return {
    cleanMatch, sticky, representative,
    evidence: {
      complete: complete && Boolean(cleanMatch), score, secondBestScore,
      margin: secondBestScore === null ? null : score - secondBestScore,
      effectiveMinScore: Math.max(...all.map((s) => s.effectiveMinScore)),
    },
    voicedDurationMs: hits.reduce((sum, hit) => sum + hit.durationMs, 0),
    summary: {
      matched, multiSpeaker, speakerName: singleMatch || sticky ? representative.bestProfile.name : '',
      score: multiSpeaker ? Math.min(...speakers.map((speaker) => speaker.score)) : roundScore(representative.score),
      rms: representative.rms,
      shouldDrop: !matched && !hits.length && options.gatePolicy === 'enrolled_only',
      reason: multiSpeaker ? 'multi_speaker' : ambiguous ? 'ambiguous_speaker' : mixed ? 'mixed_speakers'
        : partial ? 'partial_coverage' : representative.reason,
      effectiveMinScore: representative.effectiveMinScore,
      ...(profiles.length >= 2 && representative.embedding
        ? { secondBestScore: roundScore(representative.secondBestScore), margin: roundScore(representative.margin) } : {}),
      speakers, segments: scored.map(segmentDetail),
    },
  };
}

export function resolveEnrollmentSample({ samples, durationMs, complete, tooLong }, profiles, target, options, force) {
  if (tooLong) return { ok: false, error: 'audio_too_long' };
  const usable = samples.filter(({ embedding }) => embedding);
  const first = usable[0];
  if (!force && (!complete || usable.some((s) => s.embedding.length !== first.embedding.length))) {
    return { ok: false, error: 'incomplete_sample' };
  }
  if (!first || (!force && usable.length !== samples.length)) {
    const missing = samples.find((s) => !s.embedding);
    return { ok: false, error: 'insufficient_voiced_audio', rms: missing.rms, voicedFrames: missing.voicedFrames };
  }
  if (!force && durationMs >= MIN_REAL_SPEECH_DURATION_MS) {
    const scored = usable.map((sample) => scoreSample(sample, profiles, options));
    const ids = new Set(scored.filter((sample) => sample.matched).map((sample) => sample.bestProfile.id));
    if (ids.size > 1 || hasDissimilarPair(usable) || scored.some((s) =>
      s.reason === 'ambiguous_speaker' && s.secondBestScore >= s.effectiveMinScore)) {
      return { ok: false, error: 'mixed_speakers', message: 'Record a single speaker without other voices.' };
    }
    if (target && scored.some((s) => {
      const comparable = target.embedding.length === s.embedding.length;
      const targetScore = comparable ? scoreProfilePrototypes(s.embedding, target).score : -1;
      const otherWins = s.bestProfile && s.bestProfile.id !== target.id
        && s.score >= Math.max(0.58, s.effectiveMinScore) && s.score - targetScore >= 0.12;
      return otherWins || (comparable && Math.max(targetScore, dotCosine(s.embedding, target.anchor)) < MIN_ENROLLMENT_SIMILARITY);
    })) {
      return { ok: false, error: 'speaker_mismatch', message: 'The sample does not match the selected voiceprint.' };
    }
  }
  const combined = first.embedding.map((_, i) => usable.reduce((sum, s) =>
    sum + (s.embedding.length === first.embedding.length ? s.embedding[i] * Math.max(1, s.durationMs) : 0), 0));
  return { ok: true, embedding: l2Norm(combined) };
}
