import { prepareUplinkPcm16 } from './audioCodec.mjs';

export function createStreamingAsrUplink({
  device, audioCodec, preprocessPcm16, createChunkPreprocessState, createStreamingDenoiseSession, logger,
}) {
  const session = createStreamingDenoiseSession?.();
  const state = session ? null : createChunkPreprocessState?.();
  let released = false;
  return {
    async decode(batch) {
      let pcmOptions;
      const pcm = await prepareUplinkPcm16(batch, device, {
        codec: audioCodec,
        logger,
        preprocessPcm16: session
          // The decoder skips this callback for WAV or a failed Opus decode.
          ? (input, opts) => { pcmOptions = opts; return input; }
          : (preprocessPcm16 ? (input, opts) => preprocessPcm16(input, { ...opts, state }) : null),
      });
      if (released || !pcm.length) return null;
      if (!session) return pcm;
      return pcmOptions
        ? session.process(pcm, { ...pcmOptions, channels: device?.audioChannels || 1 })
        : session.bypass(pcm);
    },
    finish: () => released ? null : session?.finish(),
    getMetrics: () => session?.getMetrics(),
    release() {
      released = true;
      session?.release();
    },
  };
}
