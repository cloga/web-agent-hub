import { spawn } from 'node:child_process';
import { createDownlinkPacer, DEFAULT_LEAD_IN_SILENCE_MS, buildLeadInSilencePcm16 } from './audioCodec.mjs';
import { createDevicePacketSender, streamPrebufferedOpusPackets } from './downlinkBuffer.mjs';

const OGG_CAPTURE = Buffer.from('OggS', 'ascii');
const OPUS_HEAD = Buffer.from('OpusHead', 'ascii');
const OPUS_TAGS = Buffer.from('OpusTags', 'ascii');
const MAX_OGG_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 512;
const opusFrameMs = (ms) => [10, 20, 40, 60].includes(Number(ms)) ? Number(ms) : 60;

export function resolveStreamingFfmpegBin(ffmpegPath = '') {
  const clean = String(ffmpegPath || '').trim();
  if (clean) return clean;
  return String(process.env.FFMPEG_BIN || 'ffmpeg').trim() || 'ffmpeg';
}

/**
 * Pure-JS incremental Ogg/Opus page parser.
 * Feeds raw stdout chunks from a live Ogg/Opus stream and immediately returns
 * complete raw Opus payload packets (skipping OpusHead and OpusTags headers).
 */
export function createOggOpusStreamExtractor() {
  let buf = Buffer.alloc(0);
  let pendingLacing = [];

  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return [];
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length + incoming.length > MAX_OGG_BUFFER_BYTES) {
        buf = Buffer.alloc(0);
        pendingLacing = [];
        throw new Error(`Streaming Ogg/Opus buffer exceeded ${MAX_OGG_BUFFER_BYTES} bytes.`);
      }
      buf = buf.length > 0 ? Buffer.concat([buf, incoming]) : Buffer.from(incoming);
      const packets = [];

      while (buf.length >= 27) {
        const idx = buf.indexOf(OGG_CAPTURE);
        if (idx < 0) {
          buf = buf.subarray(Math.max(0, buf.length - 3));
          break;
        }
        if (idx > 0) buf = buf.subarray(idx);
        if (buf.length < 27) break;

        const pageSegs = buf[26];
        const headerLen = 27 + pageSegs;
        if (buf.length < headerLen) break;

        let bodyLen = 0;
        for (let i = 0; i < pageSegs; i += 1) bodyLen += buf[27 + i];
        const pageLen = headerLen + bodyLen;
        if (buf.length < pageLen) break;

        let pos = headerLen;
        for (let i = 0; i < pageSegs; i += 1) {
          const segLen = buf[27 + i];
          pendingLacing.push(buf.subarray(pos, pos + segLen));
          pos += segLen;
          if (segLen < 255) {
            const pkt = pendingLacing.length === 1
              ? Buffer.from(pendingLacing[0])
              : Buffer.concat(pendingLacing);
            pendingLacing = [];
            if (
              pkt.length > 0
              && !(pkt.length >= 8 && (pkt.subarray(0, 8).equals(OPUS_HEAD) || pkt.subarray(0, 8).equals(OPUS_TAGS)))
            ) {
              packets.push(pkt);
            }
          }
        }
        buf = buf.subarray(pageLen);
      }

      return packets;
    },
    reset() {
      buf = Buffer.alloc(0);
      pendingLacing = [];
    },
  };
}

function buildVolumeFilterArg(volume) {
  if (volume === null || volume === undefined || volume === '' || typeof volume === 'boolean') return null;
  const num = Number(volume);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(0, Math.min(100, Math.round(num)));
  if (clamped === 100) return null;
  const gain = Number((clamped / 100).toFixed(3));
  return `volume=${gain}`;
}

/**
 * Live PCM16-LE -> 60ms Opus streaming encoder backed by a single ffmpeg process
 * with -flush_packets 1 and -page_duration <frameDurationMs*1000> so Opus packets
 * emerge within ~6-15ms of each incoming PCM chunk.
 */
export function createStreamingPcm16ToOpusEncoder({
  sampleRate = 16000,
  inputSampleRate = sampleRate,
  channels = 1,
  inputChannels = 1,
  frameDurationMs = 60,
  volume = null,
  ffmpegPath = '',
  signal = null,
  spawnImpl = spawn,
} = {}) {
  const safeOutSr = Math.max(8000, Math.min(48000, Math.floor(Number(sampleRate) || 16000)));
  const safeInSr = Math.max(8000, Math.min(48000, Math.floor(Number(inputSampleRate) || safeOutSr)));
  const safeOutCh = Math.max(1, Math.min(2, Math.floor(Number(channels) || 1)));
  const safeInCh = Math.max(1, Math.min(2, Math.floor(Number(inputChannels) || 1)));
  const safeFrameMs = opusFrameMs(frameDurationMs);
  const volFilter = buildVolumeFilterArg(volume);

  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-f', 's16le', '-ar', String(safeInSr), '-ac', String(safeInCh), '-i', 'pipe:0',
    ...(volFilter ? ['-af', volFilter] : []),
    '-c:a', 'libopus', '-ar', String(safeOutSr), '-ac', String(safeOutCh),
    '-b:a', '24k', '-vbr', 'on', '-application', 'voip',
    '-frame_duration', String(safeFrameMs),
    '-flush_packets', '1',
    '-page_duration', String(safeFrameMs * 1000),
    '-f', 'ogg', 'pipe:1',
  ];

  const extractor = createOggOpusStreamExtractor();
  const queue = [];
  const stderrChunks = [];
  let stderrBytes = 0;
  let closed = false;
  let aborted = false;
  let terminalError = null;
  let waiter = null;
  let stdinEnded = false;
  let child = null;

  const wake = () => {
    if (!waiter) return;
    const fn = waiter;
    waiter = null;
    fn();
  };

  const killChild = () => {
    try { child?.stdin?.destroy?.(); } catch { /* ignore */ }
    try { child?.stdout?.destroy?.(); } catch { /* ignore */ }
    try { child?.stderr?.destroy?.(); } catch { /* ignore */ }
    try { child?.kill?.('SIGKILL'); } catch { /* ignore */ }
  };

  const finish = (err = null) => {
    if (err && !terminalError && !aborted) terminalError = err;
    if (closed) return;
    closed = true;
    signal?.removeEventListener?.('abort', onAbort);
    wake();
  };

  const fail = (err) => {
    if (closed || aborted) return;
    if (err && !terminalError) terminalError = err;
    killChild();
    finish(err);
  };

  const abort = () => {
    if (aborted) return;
    aborted = true;
    killChild();
    finish();
  };

  const onAbort = () => abort();
  if (signal?.aborted) {
    aborted = true;
    closed = true;
  } else {
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      child = spawnImpl(resolveStreamingFfmpegBin(ffmpegPath), args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      finish(err);
    }
  }

  if (child) {
    child.stdin?.on?.('error', () => { /* ignore EPIPE on early abort */ });
    child.stdout?.on?.('data', (chunk) => {
      if (aborted || closed) return;
      try {
        const packets = extractor.push(chunk);
        if (packets.length > 0) {
          for (const pkt of packets) queue.push(pkt);
          wake();
        }
      } catch (err) {
        fail(err);
      }
    });
    child.stderr?.on?.('data', (chunk) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const slice = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.on?.('error', (err) => {
      finish(err);
    });
    child.on?.('close', (code) => {
      if (code !== 0 && !aborted && !terminalError) {
        const detail = Buffer.concat(stderrChunks).toString('utf8').trim();
        const err = new Error(`Streaming ffmpeg exited with code ${code}${detail ? `: ${detail}` : ''}`);
        err.code = 'FFMPEG_STREAM_ERROR';
        finish(err);
        return;
      }
      finish();
    });
  }

  async function writePcm(pcmChunk) {
    if (aborted || closed || stdinEnded || !child?.stdin || child.stdin.destroyed) return;
    const buf = Buffer.isBuffer(pcmChunk) ? pcmChunk : Buffer.from(pcmChunk || []);
    if (buf.length === 0) return;
    const ok = child.stdin.write(buf);
    if (ok) return;
    await new Promise((resolve) => {
      const done = () => {
        child.stdin?.removeListener?.('drain', done);
        child.stdin?.removeListener?.('close', done);
        child.stdin?.removeListener?.('error', done);
        signal?.removeEventListener?.('abort', done);
        resolve();
      };
      if (aborted || closed || child.stdin.destroyed) { resolve(); return; }
      child.stdin.once('drain', done);
      child.stdin.once('close', done);
      child.stdin.once('error', done);
      signal?.addEventListener?.('abort', done, { once: true });
    });
  }

  function endInput() {
    if (stdinEnded) return;
    stdinEnded = true;
    try { child?.stdin?.end?.(); } catch { /* ignore */ }
  }

  async function* packets() {
    while (true) {
      while (queue.length > 0) {
        if (aborted) return;
        yield queue.shift();
      }
      if (closed) {
        if (terminalError && !aborted) throw terminalError;
        return;
      }
      await new Promise((resolve) => {
        waiter = resolve;
      });
    }
  }

  return {
    writePcm,
    endInput,
    abort,
    [Symbol.asyncIterator]: packets,
  };
}

/**
 * Determine whether a speechProvider + device pair supports direct chunk-by-chunk
 * PCM -> 60ms Opus streaming without bypassing custom mock audioCodec stubs.
 */
export function canUseDirectStreamingTts({ device, speechProvider, audioCodec = null } = {}) {
  if (!device || device.audioFormat !== 'opus') return false;
  if (!speechProvider?.configured || typeof speechProvider.synthesizeStream !== 'function') return false;
  if (audioCodec?.encodeAudioToOpus && typeof audioCodec.createPcmStreamEncoder !== 'function') {
    return false;
  }
  return true;
}

/**
 * Stream TTS audio directly from speechProvider.synthesizeStream() -> live 60ms Opus
 * encoder -> paced StackChan downlink frames as chunks arrive (zero whole-sentence wait).
 *
 * Returns `{ handled: false }` if streaming is inapplicable or ffmpeg cannot spawn before
 * any packet is emitted, allowing callers to fall back seamlessly to synthesize().
 */
export async function streamDirectTtsToDevice({
  device,
  text,
  synthOpts = {},
  speechProvider,
  audioCodec = null,
  volume = null,
  pacer = null,
  encodeFrame,
  opusMsgType,
  expectedAudioEpoch = null,
  signal = null,
  pacing = true,
  prebufferFrames = 5,
  prebufferMaxWaitMs = undefined,
  refillMaxWaitMs = undefined,
  leadInSilenceMs = pacing ? DEFAULT_LEAD_IN_SILENCE_MS : 0,
  drain = false,
  onBeforeFirstPacket = null,
  onFirstPacket = null,
  onChunkStarted = null,
  logger = console,
} = {}) {
  if (!canUseDirectStreamingTts({ device, speechProvider, audioCodec })) {
    return { handled: false, sentPackets: 0, firstPacketMs: null };
  }
  const resolveExpectedEpoch = () => (typeof expectedAudioEpoch === 'function' ? expectedAudioEpoch() : expectedAudioEpoch);
  const isStaleOrAborted = () => {
    const exp = resolveExpectedEpoch();
    return Boolean(signal?.aborted)
      || (exp !== null && exp !== undefined && Number(device?.audioEpoch || 0) !== exp)
      || device?.conn?.readyState !== 'open';
  };
  if (isStaleOrAborted()) {
    return { handled: true, sentPackets: 0, firstPacketMs: null };
  }

  const sampleRate = Math.max(8000, Math.min(48000, Math.floor(Number(device?.audioSampleRate) || 16000)));
  const channels = Math.max(1, Math.min(2, Math.floor(Number(device?.audioChannels) || 1)));
  const frameDurationMs = Math.max(10, Math.min(120, Math.floor(Number(device?.audioFrameDurationMs) || 60)));
  const needsSoftwareVolume = device?.mcpSupported !== true && volume !== null && volume !== undefined;
  const startedAt = Date.now();

  const streamAbort = new AbortController();
  const onExternalAbort = () => {
    if (!streamAbort.signal.aborted) streamAbort.abort(signal?.reason || new Error('Aborted'));
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let encoder = null;
  let sentPackets = 0;
  let firstPacketMs = null;
  let beforeHookRan = false;

  try {
    const streamRes = await speechProvider.synthesizeStream(text, {
      ...synthOpts,
      sampleRate,
      signal: streamAbort.signal,
    });
    if (!streamRes || !streamRes.chunks) {
      return { handled: false, sentPackets: 0, firstPacketMs: null };
    }
    if (isStaleOrAborted()) {
      streamAbort.abort(new Error('Stale or aborted before stream start'));
      try { await streamRes.chunks?.return?.(); } catch { /* ignore */ }
      return { handled: true, sentPackets: 0, firstPacketMs: null };
    }

    const encOpts = {
      sampleRate,
      inputSampleRate: streamRes.sampleRate || sampleRate,
      channels,
      inputChannels: streamRes.channels || 1,
      frameDurationMs,
      ...(needsSoftwareVolume ? { volume } : {}),
      signal: streamAbort.signal,
    };
    encoder = typeof audioCodec?.createPcmStreamEncoder === 'function'
      ? audioCodec.createPcmStreamEncoder(encOpts)
      : createStreamingPcm16ToOpusEncoder(encOpts);

    let leadInPending = buildLeadInSilencePcm16(encOpts.inputSampleRate, encOpts.inputChannels, leadInSilenceMs);
    const bytesPerFrame = encOpts.inputSampleRate * encOpts.inputChannels * 2 * opusFrameMs(frameDurationMs) / 1000;
    const firstSpeechPacket = Math.floor(leadInPending.length / bytesPerFrame) + 1;
    let producerError = null;
    const pumpPromise = (async () => {
      try {
        for await (const pcmChunk of streamRes.chunks) {
          if (isStaleOrAborted() || streamAbort.signal.aborted) {
            if (!streamAbort.signal.aborted) streamAbort.abort(new Error('Stale audioEpoch'));
            encoder.abort();
            return;
          }
          const outChunk = leadInPending.length > 0 && pcmChunk?.length > 0 ? Buffer.concat([leadInPending, pcmChunk]) : pcmChunk;
          if (leadInPending.length > 0 && pcmChunk?.length > 0) leadInPending = Buffer.alloc(0);
          await encoder.writePcm(outChunk);
        }
        encoder.endInput();
      } catch (err) {
        if (!streamAbort.signal.aborted && !isStaleOrAborted()) {
          producerError = err;
        }
        encoder.abort();
      }
    })();

    const activePacer = pacer || createDownlinkPacer({ frameDurationMs, prebufferFrames, pacing });
    const sendPacket = createDevicePacketSender(device, { encodeFrame, opusMsgType });

    try {
      await streamPrebufferedOpusPackets({
        encoder, pacer: activePacer, prebufferFrames, pacing, signal: streamAbort.signal,
        ...(prebufferMaxWaitMs !== undefined ? { prebufferMaxWaitMs } : {}),
        ...(refillMaxWaitMs !== undefined ? { refillMaxWaitMs } : {}),
        isStaleOrAborted: () => {
          if (!isStaleOrAborted()) return false;
          if (!streamAbort.signal.aborted) streamAbort.abort(new Error('Stale audioEpoch'));
          encoder.abort();
          return true;
        },
        onBeforeFirstPacket: async () => {
          beforeHookRan = true;
          if (typeof onBeforeFirstPacket !== 'function') return true;
          const proceed = await onBeforeFirstPacket();
          if (proceed === false || isStaleOrAborted()) {
            if (!streamAbort.signal.aborted) streamAbort.abort(new Error('Cancelled in onBeforeFirstPacket'));
            encoder.abort();
            return false;
          }
          return true;
        },
        onPacketSent: ({ sentPackets: count }) => {
          sentPackets = count;
          if (count === 1) {
            firstPacketMs = Math.max(0, Date.now() - startedAt);
            onFirstPacket?.({ firstPacketMs, provider: streamRes.provider || 'volcengine' });
          }
          if (count === firstSpeechPacket) onChunkStarted?.(0);
        },
        sendPacket,
      });
    } catch (encErr) {
      if (!streamAbort.signal.aborted) streamAbort.abort(encErr);
      encoder.abort();
      await pumpPromise;
      if (producerError) throw producerError;
      if (sentPackets === 0 && (encErr?.code === 'ENOENT' || encErr?.code === 'FFMPEG_STREAM_ERROR')) {
        logger?.warn?.(`[stackchan-gateway] streaming TTS encoder unavailable, falling back to buffered TTS: ${encErr?.message || encErr}`);
        return { handled: false, sentPackets: 0, firstPacketMs: null };
      }
      throw encErr;
    }

    await pumpPromise;
    if (producerError) {
      if (sentPackets === 0) throw producerError;
      logger?.warn?.(`[stackchan-gateway] streaming TTS interrupted after ${sentPackets} packet(s): ${producerError?.message || producerError}`);
    }
    if (sentPackets === 0 && !beforeHookRan && !isStaleOrAborted()) {
      return { handled: false, sentPackets: 0, firstPacketMs: null };
    }
    if (drain && sentPackets > 0 && !isStaleOrAborted()) {
      await activePacer.drain(streamAbort.signal);
    }
    return {
      handled: true,
      sentPackets,
      firstPacketMs,
      provider: streamRes.provider || 'volcengine',
      direct: true,
    };
  } finally {
    signal?.removeEventListener?.('abort', onExternalAbort);
    if (!streamAbort.signal.aborted && sentPackets === 0) {
      streamAbort.abort();
    }
    encoder?.abort?.();
  }
}

export function canUseBidirectionalTts({ device, speechProvider, audioCodec = null, voice = '' } = {}) {
  if (!device || device.audioFormat !== 'opus') return false;
  if (!speechProvider?.configured || typeof speechProvider.openBidirectionalTtsStream !== 'function') return false;
  if (audioCodec?.encodeAudioToOpus && typeof audioCodec.createPcmStreamEncoder !== 'function') {
    return false;
  }
  if (typeof speechProvider.canOpenBidirectionalTtsStream === 'function') {
    if (!speechProvider.canOpenBidirectionalTtsStream({ voice })) return false;
  }
  const ttsProv = String(speechProvider.getTtsProvider?.() || '').trim().toLowerCase();
  if (ttsProv === 'azure') return false;
  const effectiveVoice = String(voice || speechProvider.getVoice?.() || '').trim();
  if (effectiveVoice && /^[a-z]{2,3}-[A-Z]{2}-/i.test(effectiveVoice)) return false;
  return true;
}

/**
 * Pre-warmed bidirectional TTS downlink session (Volcengine 3.0 WebSocket -> single live
 * 60ms Opus encoder -> paced StackChan downlink). Opens the 3.0 WS while the LLM thinks,
 * lazily spawns ffmpeg on first pushed text, and streams all sentences continuously over
 * one persistent WebSocket.
 */
export function createBidirectionalTtsDownlinkSession({
  device,
  synthOpts = {},
  speechProvider,
  audioCodec = null,
  volume = null,
  pacer = null,
  encodeFrame,
  opusMsgType,
  expectedAudioEpoch = null,
  signal = null,
  pacing = true,
  prebufferFrames = 5,
  prebufferMaxWaitMs = undefined,
  refillMaxWaitMs = undefined,
  leadInSilenceMs = pacing ? DEFAULT_LEAD_IN_SILENCE_MS : 0,
  onBeforeFirstPacket = null,
  onFirstPacket = null,
  onChunkStarted = null,
  onFallbackNeeded = null,
  logger = console,
} = {}) {
  if (!canUseBidirectionalTts({ device, speechProvider, audioCodec, voice: synthOpts?.voice || '' })) return null;
  const resolveExpectedEpoch = () => (typeof expectedAudioEpoch === 'function' ? expectedAudioEpoch() : expectedAudioEpoch);
  const isStaleOrAborted = () => {
    const exp = resolveExpectedEpoch();
    return Boolean(signal?.aborted)
      || (exp !== null && exp !== undefined && Number(device?.audioEpoch || 0) !== exp)
      || device?.conn?.readyState !== 'open';
  };
  if (isStaleOrAborted()) return null;

  const sampleRate = Math.max(8000, Math.min(48000, Math.floor(Number(device?.audioSampleRate) || 16000)));
  const channels = Math.max(1, Math.min(2, Math.floor(Number(device?.audioChannels) || 1)));
  const frameDurationMs = Math.max(10, Math.min(120, Math.floor(Number(device?.audioFrameDurationMs) || 60)));
  const needsSoftwareVolume = device?.mcpSupported !== true && volume !== null && volume !== undefined;

  const sessionAbort = new AbortController();
  let wsSession = null;
  let encoder = null;
  let openDone = false;
  let openUnavailable = false;
  let openError = null;
  let finishRequested = false;
  let aborted = false;
  let sentPackets = 0;
  let firstTextAt = null;
  let firstPacketMs = null;
  let beforeHookRan = false;
  let fallbackNotified = false;
  let pumpPromise = null;
  const preOpenTexts = [];
  // FLUSHED gives the end of a text batch in source PCM, not a playback ack.
  // Advance the next batch only when a sent Opus frame crosses that offset.
  const starts = [0];
  let nextChunk = 0;
  const sendText = (text) => {
    if (!wsSession.sendText(text)) return false;
    if (onChunkStarted) wsSession.flush?.((bytes) => starts.push(bytes));
    return true;
  };

  const notifyFallbackOnce = (err = null, { force = false } = {}) => {
    if (fallbackNotified || (!force && aborted) || isStaleOrAborted() || sentPackets > 0 || beforeHookRan) return;
    fallbackNotified = true;
    try { onFallbackNeeded?.({ error: err }); } catch { /* ignore */ }
  };

  const teardownNow = (useInterrupt = false) => {
    if (aborted) return;
    aborted = true;
    signal?.removeEventListener?.('abort', onExternalAbort);
    if (!sessionAbort.signal.aborted) sessionAbort.abort(signal?.reason || new Error('Bidirectional TTS aborted'));
    if (useInterrupt) wsSession?.interrupt?.();
    else wsSession?.abort?.();
    encoder?.abort?.();
  };

  const onExternalAbort = () => teardownNow(true);
  if (signal) {
    if (signal.aborted) teardownNow(true);
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  // Pre-warm the 3.0 WebSocket immediately while the LLM computes its first tokens (zero ffmpeg spawned yet).
  const openPromise = Promise.resolve()
    .then(() => speechProvider.openBidirectionalTtsStream({
      ...synthOpts,
      sampleRate,
      signal: sessionAbort.signal,
    }))
    .then((session) => {
      openDone = true;
      if (!session || aborted || isStaleOrAborted()) {
        session?.abort?.();
        openUnavailable = true;
        if (!aborted && !isStaleOrAborted()) notifyFallbackOnce(null);
        return null;
      }
      wsSession = session;
      while (preOpenTexts.length > 0 && !aborted) {
        sendText(preOpenTexts.shift());
      }
      if (finishRequested && !aborted) {
        wsSession.finishInput();
      }
      return wsSession;
    })
    .catch((err) => {
      openDone = true;
      openError = err;
      openUnavailable = true;
      notifyFallbackOnce(err);
      return null;
    });

  const activePacer = pacer || createDownlinkPacer({ frameDurationMs, prebufferFrames, pacing });
  const sendPacket = createDevicePacketSender(device, { encodeFrame, opusMsgType });

  const startPumpIfNeeded = () => {
    if (pumpPromise) return pumpPromise;
    pumpPromise = (async () => {
      try {
        const session = await openPromise;
        if (!session) {
          if (aborted || isStaleOrAborted()) {
            return { handled: true, fallbackNeeded: false, sentPackets: 0, firstPacketMs: null, error: null };
          }
          notifyFallbackOnce(openError);
          return { handled: false, fallbackNeeded: true, sentPackets: 0, firstPacketMs: null, error: openError };
        }
        if (aborted || isStaleOrAborted()) {
          session.interrupt?.();
          return { handled: true, fallbackNeeded: false, sentPackets: 0, firstPacketMs: null, error: null };
        }

        const encOpts = {
          sampleRate,
          inputSampleRate: session.sampleRate || sampleRate,
          channels,
          inputChannels: session.channels || 1,
          frameDurationMs,
          ...(needsSoftwareVolume ? { volume } : {}),
          signal: sessionAbort.signal,
        };
        encoder = typeof audioCodec?.createPcmStreamEncoder === 'function'
          ? audioCodec.createPcmStreamEncoder(encOpts)
          : createStreamingPcm16ToOpusEncoder(encOpts);

        const bytesPerFrame = encOpts.inputSampleRate * encOpts.inputChannels * 2 * opusFrameMs(frameDurationMs) / 1000;
        let fedBytes = 0;
        let leadInPending = buildLeadInSilencePcm16(encOpts.inputSampleRate, encOpts.inputChannels, leadInSilenceMs);
        const leadBytes = leadInPending.length;
        let producerError = null;
        const feedPcm = (async () => {
          try {
            for await (const pcmChunk of session) {
              if (aborted || isStaleOrAborted() || sessionAbort.signal.aborted) { teardownNow(true); return; }
              fedBytes += pcmChunk.length;
              const outChunk = leadInPending.length > 0 && pcmChunk?.length > 0 ? Buffer.concat([leadInPending, pcmChunk]) : pcmChunk;
              if (leadInPending.length > 0 && pcmChunk?.length > 0) leadInPending = Buffer.alloc(0);
              await encoder.writePcm(outChunk);
            }
            encoder.endInput();
          } catch (err) {
            if (!aborted && !sessionAbort.signal.aborted && !isStaleOrAborted()) {
              producerError = err;
            }
            encoder.abort();
          }
        })();

        try {
          await streamPrebufferedOpusPackets({
            encoder, pacer: activePacer, prebufferFrames, pacing, signal: sessionAbort.signal,
            ...(prebufferMaxWaitMs !== undefined ? { prebufferMaxWaitMs } : {}),
            ...(refillMaxWaitMs !== undefined ? { refillMaxWaitMs } : {}),
            isStaleOrAborted: () => { if (!aborted && !isStaleOrAborted()) return false; teardownNow(true); return true; },
            onBeforeFirstPacket: async () => {
              beforeHookRan = true;
              if (typeof onBeforeFirstPacket !== 'function') return true;
              const proceed = await onBeforeFirstPacket();
              if (proceed === false || aborted || isStaleOrAborted()) { teardownNow(true); return false; }
              return true;
            },
            onPacketSent: ({ sentPackets: count }) => {
              sentPackets = count;
              if (count === 1) {
                firstPacketMs = firstTextAt !== null ? Math.max(0, Date.now() - firstTextAt) : 0;
                onFirstPacket?.({ firstPacketMs, provider: session.provider || 'volcengine' });
              }
              const delivered = Math.min(fedBytes, count * bytesPerFrame - leadBytes);
              while (onChunkStarted && nextChunk < starts.length && delivered > starts[nextChunk]) {
                onChunkStarted(nextChunk++);
              }
            },
            sendPacket,
          });
        } catch (encErr) {
          const wasAborted = aborted;
          teardownNow(true);
          await feedPcm;
          if (producerError) {
            if (sentPackets === 0 && !beforeHookRan) {
              logger?.warn?.(`[stackchan-gateway] bidirectional 3.0 WS failed before audio, falling back: ${producerError?.message || producerError}`);
              notifyFallbackOnce(producerError, { force: !wasAborted });
              return { handled: false, fallbackNeeded: true, sentPackets: 0, firstPacketMs: null, error: producerError };
            }
            return { handled: true, fallbackNeeded: false, sentPackets, firstPacketMs, error: producerError };
          }
          if (sentPackets === 0 && !beforeHookRan && (encErr?.code === 'ENOENT' || encErr?.code === 'FFMPEG_STREAM_ERROR')) {
            logger?.warn?.(`[stackchan-gateway] bidirectional streaming TTS encoder unavailable, falling back: ${encErr?.message || encErr}`);
            notifyFallbackOnce(null, { force: !wasAborted });
            return { handled: false, fallbackNeeded: true, sentPackets: 0, firstPacketMs: null, error: null };
          }
          return { handled: true, fallbackNeeded: false, sentPackets, firstPacketMs, error: encErr };
        }

        await feedPcm;
        if (producerError) {
          // Any pre-audio 3.0 WS failure (WS_CLOSED, ETIMEDOUT, WS_SEND_ERROR, auth/forbidden, empty audio)
          // falls back cleanly in order to HTTP streaming / buffered TTS so the user never gets silence.
          if (sentPackets === 0 && !beforeHookRan) {
            logger?.warn?.(`[stackchan-gateway] bidirectional 3.0 WS failed before audio (${producerError?.code || 'ERR'}), falling back: ${producerError?.message || producerError}`);
            notifyFallbackOnce(producerError);
            return { handled: false, fallbackNeeded: true, sentPackets: 0, firstPacketMs: null, error: producerError };
          }
          if (sentPackets > 0) {
            logger?.warn?.(`[stackchan-gateway] bidirectional 3.0 TTS interrupted after ${sentPackets} packet(s): ${producerError?.message || producerError}`);
            return { handled: true, fallbackNeeded: false, sentPackets, firstPacketMs, error: null };
          }
          return { handled: true, fallbackNeeded: false, sentPackets: 0, firstPacketMs, error: producerError };
        }
        if (sentPackets === 0 && !beforeHookRan && !aborted && !isStaleOrAborted()) {
          notifyFallbackOnce(null);
          return { handled: false, fallbackNeeded: true, sentPackets: 0, firstPacketMs: null, error: null };
        }
        return { handled: true, fallbackNeeded: false, sentPackets, firstPacketMs, error: null };
      } finally {
        signal?.removeEventListener?.('abort', onExternalAbort);
        encoder?.abort?.();
        wsSession?.abort?.();
      }
    })();
    return pumpPromise;
  };

  function pushText(text) {
    const clean = String(text || '').trim();
    if (!clean || aborted || finishRequested || isStaleOrAborted()) return false;
    if (openDone && (openUnavailable || !wsSession || wsSession.isClosed())) return false;
    if (firstTextAt === null) firstTextAt = Date.now();
    if (wsSession) {
      if (!sendText(clean)) return false;
    } else {
      preOpenTexts.push(clean);
    }
    startPumpIfNeeded();
    return true;
  }

  async function finish() {
    finishRequested = true;
    if (firstTextAt === null) {
      teardownNow(false);
      await openPromise;
      signal?.removeEventListener?.('abort', onExternalAbort);
      return { handled: false, fallbackNeeded: false, sentPackets: 0, firstPacketMs: null, error: null };
    }
    if (wsSession && !aborted) {
      wsSession.finishInput();
    }
    return startPumpIfNeeded();
  }

  return {
    pushText,
    finish,
    interrupt: () => teardownNow(true),
    abort: () => teardownNow(false),
    waitSettled: async () => {
      if (pumpPromise) await pumpPromise;
      else await openPromise;
    },
    hasSentText: () => firstTextAt !== null,
    getSentPackets: () => sentPackets,
    isUnavailable: () => openDone && (openUnavailable || !wsSession || wsSession.isClosed()),
  };
}
