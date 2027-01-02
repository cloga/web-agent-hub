import { prepareUplinkPcm16 } from './audioCodec.mjs';
import { createAsrAudioMeter } from './asrAudioMetrics.mjs';

export function createStreamingAsrUplink({
  device, audioCodec, preprocessPcm16, createChunkPreprocessState, createStreamingDenoiseSession, capture, logger,
}) {
  const session = createStreamingDenoiseSession?.();
  const state = session ? null : createChunkPreprocessState?.();
  let released = false;
  const levels = createAsrAudioMeter();
  const channels = Math.max(1, Math.min(2, Math.floor(Number(device?.audioChannels) || 1)));
  let sampleRate;
  let audioDurationMs = 0;
  let capturePcm = Boolean(capture);
  let pcmOnly = true;
  function observeOutput(pcm) {
    if (pcm?.length) {
      levels.addDenoised(pcm);
      if (capturePcm) capture.append('denoised', pcm, sampleRate, channels);
    }
    return pcm;
  }
  return {
    async decode(batch) {
      let pcmOptions;
      const pcm = await prepareUplinkPcm16(batch, device, {
        codec: audioCodec,
        logger,
        // The decoder skips this callback for WAV or a failed Opus decode.
        preprocessPcm16: (input, opts) => {
          if (released) return input;
          pcmOptions = opts;
          sampleRate = opts.sampleRate;
          audioDurationMs += input.length * 500 / (channels * sampleRate);
          levels.addRaw(input);
          if (capturePcm) capture.append('raw', input, sampleRate, channels);
          return session ? input : preprocessPcm16?.(input, { ...opts, state }) || input;
        },
      });
      if (released || !pcm.length) return null;
      if (!pcmOptions) {
        pcmOnly = false;
        capturePcm = false;
        capture?.resetAudio(); // An encoded fallback cannot be represented as a PCM capture.
        return session ? session.bypass(pcm) : pcm;
      }
      return observeOutput(session ? session.process(pcm, { ...pcmOptions, channels }) : pcm);
    },
    get pcmOnly() { return pcmOnly; },
    get neuralActive() { return channels === 1 && pcmOnly && session?.neuralActive === true; },
    finish: () => released ? null : observeOutput(session?.finish()),
    getMetrics: () => ({ ...session?.getMetrics(), ...levels.metrics(), rawAudioDurationMs: Math.round(audioDurationMs) || undefined }),
    release() {
      released = true;
      session?.release();
    },
  };
}
