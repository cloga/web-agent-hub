function pcm16SumSquares(pcm) {
  let total = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i);
    total += sample * sample;
  }
  return total;
}

export function computePcm16Rms(pcmBuffer) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || []);
  const count = Math.floor(pcm.length / 2);
  return count ? Math.sqrt(pcm16SumSquares(pcm) / count) : 0;
}

const db = (ratio) => Math.round(200 * Math.log10(ratio)) / 10;

export const DEFAULT_SPEECH_RMS_THRESHOLD = 180;
export const SPEECH_FLOOR_DB = db(DEFAULT_SPEECH_RMS_THRESHOLD / 32768);
export const MIN_OVER_ATTENUATED_BYTES = 1600;
export const MIN_OVER_ATTENUATED_INPUT_RMS = 400;
export const MAX_OVER_ATTENUATED_OUTPUT_RMS = 60;
export const OVER_ATTENUATED_MIN_RATIO = 10;

export function isOverAttenuated(input, output) {
  if (!input?.length || !output?.length) return false;
  if (input.length < MIN_OVER_ATTENUATED_BYTES || output.length < MIN_OVER_ATTENUATED_BYTES) return false;
  const inRms = computePcm16Rms(input);
  if (inRms < MIN_OVER_ATTENUATED_INPUT_RMS) return false;
  const outRms = computePcm16Rms(output);
  const ratio = inRms / Math.max(1, outRms);
  return ratio > 15 || (outRms < MAX_OVER_ATTENUATED_OUTPUT_RMS && ratio >= OVER_ATTENUATED_MIN_RATIO);
}

export function createAsrAudioMeter() {
  const raw = { sum: 0, count: 0 };
  const denoised = { sum: 0, count: 0 };
  function add(track, pcm) {
    if (!pcm?.length) return;
    track.sum += pcm16SumSquares(pcm);
    track.count += Math.floor(pcm.length / 2);
  }
  const level = ({ sum, count }) => count ? Math.max(1, Math.sqrt(sum / count)) : null;
  return {
    addRaw: (pcm) => add(raw, pcm),
    addDenoised: (pcm) => add(denoised, pcm),
    metrics() {
      const before = level(raw), after = level(denoised);
      return {
        rawRmsDb: before === null ? null : db(before / 32768),
        denoisedRmsDb: after === null ? null : db(after / 32768),
        denoiseAttenuationDb: before === null || after === null ? null : db(before / after),
      };
    },
  };
}
