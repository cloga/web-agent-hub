import { STACKCHAN_MSG, encodeStackChanFrame, buildTtsState, buildEmotionMessage } from './protocol.mjs';
import { prepareDownlinkPackets, sendDownlinkAudio } from './audioCodec.mjs';

export const DEFAULT_THINKING_CUE_DELAY_MS = 750;
export const DEFAULT_THINKING_CUE_KEEPALIVE_MS = 4500;
const MAX_CACHE_ENTRIES = 12;

export const THINKING_CUE_PHRASES = Object.freeze({
  normal: Object.freeze(['嗯，我想想。', '让我想一想。']),
  tool: Object.freeze(['好，我查一下。', '稍等，我想想。']),
});

function resolveDelayMs(raw, fallback = DEFAULT_THINKING_CUE_DELAY_MS) {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return num <= 0 ? 0 : Math.round(num);
}

function normalizePhraseList(list, fallback) {
  const arr = Array.isArray(list)
    ? list.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  return arr.length > 0 ? arr : [...fallback];
}

export function createThinkingCueController({
  speechProvider = null,
  audioCodec = null,
  downlinkPacing = true,
  downlinkPrebufferFrames = 3,
  delayMs = DEFAULT_THINKING_CUE_DELAY_MS,
  keepaliveMs = DEFAULT_THINKING_CUE_KEEPALIVE_MS,
  enabled = true,
  phrases = THINKING_CUE_PHRASES,
  logger = console,
} = {}) {
  const isEnabled = Boolean(enabled);
  const effectiveDelayMs = resolveDelayMs(delayMs, DEFAULT_THINKING_CUE_DELAY_MS);
  const effectiveKeepaliveMs = resolveDelayMs(keepaliveMs, DEFAULT_THINKING_CUE_KEEPALIVE_MS);
  const normalPhrases = normalizePhraseList(phrases?.normal, THINKING_CUE_PHRASES.normal);
  const toolPhrases = normalizePhraseList(phrases?.tool, THINKING_CUE_PHRASES.tool);

  const cache = new Map();
  const inFlightMap = new Map();
  let normalCursor = 0;
  let toolCursor = 0;

  function getTtsProviderKey() {
    return String(
      (typeof speechProvider?.getTtsProvider === 'function' ? speechProvider.getTtsProvider() : '')
      || (typeof speechProvider?.getProvider === 'function' ? speechProvider.getProvider() : '')
      || speechProvider?.provider
      || 'default',
    ).trim() || 'default';
  }

  function getVoiceKey() {
    return String(
      typeof speechProvider?.getVoice === 'function' ? speechProvider.getVoice() : '',
    ).trim();
  }

  function makeCacheKey(phrase) {
    return `${getTtsProviderKey()}:${getVoiceKey()}:${phrase}`;
  }

  function setCacheEntry(key, packets) {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, packets);
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  function getCacheSize() {
    return cache.size;
  }

  function warmPhrase(phrase, { device = null, volume = null } = {}) {
    const clean = String(phrase || '').trim();
    if (!clean || !isEnabled || effectiveDelayMs <= 0 || !speechProvider?.configured || typeof speechProvider.synthesize !== 'function') {
      return Promise.resolve(null);
    }
    const key = makeCacheKey(clean);
    if (cache.has(key)) {
      const hit = cache.get(key);
      setCacheEntry(key, hit);
      return Promise.resolve(hit);
    }
    if (inFlightMap.has(key)) {
      return inFlightMap.get(key);
    }

    const prepDevice = device
      ? {
        audioFormat: device.audioFormat || 'opus',
        audioSampleRate: device.audioSampleRate || 16000,
        audioChannels: device.audioChannels || 1,
        audioFrameDurationMs: device.audioFrameDurationMs || 60,
        mcpSupported: device.mcpSupported,
      }
      : {
        audioFormat: 'opus',
        audioSampleRate: 16000,
        audioChannels: 1,
        audioFrameDurationMs: 60,
        mcpSupported: true,
      };

    const task = (async () => {
      try {
        const synth = await speechProvider.synthesize(clean);
        if (!synth?.audio?.length) return null;
        const packets = await prepareDownlinkPackets(prepDevice, synth.audio, {
          codec: audioCodec,
          volume,
          logger,
        });
        if (Array.isArray(packets) && packets.length > 0) {
          setCacheEntry(key, packets);
          return packets;
        }
        return null;
      } catch (err) {
        logger?.debug?.(`[stackchan-gateway] thinking cue warmup skipped (${clean}): ${err?.message || err}`);
        return null;
      } finally {
        inFlightMap.delete(key);
      }
    })();

    inFlightMap.set(key, task);
    return task;
  }

  function warmUp({ device = null, volume = null } = {}) {
    if (!isEnabled || effectiveDelayMs <= 0 || !speechProvider?.configured) {
      return Promise.resolve([]);
    }
    const targets = [normalPhrases[0], toolPhrases[0]].filter(Boolean);
    return Promise.allSettled(targets.map((phrase) => warmPhrase(phrase, { device, volume })));
  }

  function startTurnCue({
    device,
    signal = null,
    volume = null,
    isDeepOrTool = false,
    shouldCancel = null,
  } = {}) {
    if (!isEnabled || effectiveDelayMs <= 0 || !device || device?.conn?.readyState !== 'open' || signal?.aborted) {
      return {
        cancel() {},
        handoffTtsSession: () => ({ ttsAlreadyStarted: false }),
        waitForIdle: () => Promise.resolve(),
        fired: () => false,
      };
    }

    let cancelled = false;
    let handedOff = false;
    let fired = false;
    let ttsSessionOpen = false;
    let playingPromise = null;
    let timer = null;
    let keepaliveTimer = null;
    const cueAbort = new AbortController();

    const cleanupTurnSignal = () => {
      signal?.removeEventListener?.('abort', onTurnAbort);
    };

    const stopKeepalive = () => {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    };

    const emitStopOnce = () => {
      if (!ttsSessionOpen) return;
      ttsSessionOpen = false;
      stopKeepalive();
      if (device?.conn?.readyState !== 'open') return;
      device.conn.sendJson(buildTtsState('stop'));
      if (signal?.reason && typeof signal.reason === 'object') signal.reason.ttsStopSent = true;
    };

    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      stopKeepalive();
      cleanupTurnSignal();
      if (!cueAbort.signal.aborted) {
        cueAbort.abort(new Error('Thinking cue cancelled'));
      }
      if (!handedOff) emitStopOnce();
    };

    const handoffTtsSession = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      stopKeepalive();
      cleanupTurnSignal();
      const ttsAlreadyStarted = Boolean(ttsSessionOpen);
      handedOff = true;
      ttsSessionOpen = false;
      cancelled = true;
      if (!cueAbort.signal.aborted) {
        cueAbort.abort(new Error('Thinking cue handed off to reply'));
      }
      return { ttsAlreadyStarted };
    };

    const onTurnAbort = () => cancel();
    signal?.addEventListener?.('abort', onTurnAbort, { once: true });

    timer = setTimeout(() => {
      timer = null;
      if (cancelled || handedOff || signal?.aborted || shouldCancel?.() || device?.conn?.readyState !== 'open') {
        cleanupTurnSignal();
        return;
      }
      fired = true;
      const pool = isDeepOrTool ? toolPhrases : normalPhrases;
      const phrase = isDeepOrTool
        ? pool[toolCursor++ % pool.length]
        : pool[normalCursor++ % pool.length];
      const key = makeCacheKey(phrase);
      const packets = cache.get(key);

      playingPromise = (async () => {
        try {
          if (cancelled || handedOff || cueAbort.signal.aborted || signal?.aborted || device?.conn?.readyState !== 'open') {
            return;
          }
          device.conn.sendJson(buildEmotionMessage('doubtful'));
          if (Array.isArray(packets) && packets.length > 0) {
            if (cancelled || handedOff || cueAbort.signal.aborted || signal?.aborted || device?.conn?.readyState !== 'open') {
              return;
            }
            // Keep ONE single tts:start session open across cue -> real reply;
            // never emit an intermediate tts:stop because Xiaozhi ESP32 auto mode
            // immediately transitions to listening and sends listen:start on tts:stop.
            ttsSessionOpen = true;
            device.conn.sendJson(buildTtsState('start'));
            device.conn.sendJson(buildTtsState('sentence_start', phrase));
            await sendDownlinkAudio(device, Buffer.alloc(0), {
              encodeFrame: encodeStackChanFrame,
              opusMsgType: STACKCHAN_MSG.OPUS,
              codec: audioCodec,
              volume,
              preparedPackets: packets,
              pacing: downlinkPacing,
              prebufferFrames: downlinkPrebufferFrames,
              signal: cueAbort.signal,
              drain: true,
              logger,
            });
            if (!cancelled && !handedOff && !cueAbort.signal.aborted && !signal?.aborted && ttsSessionOpen && device?.conn?.readyState === 'open') {
              device.conn.sendJson(buildTtsState('sentence_end', phrase));
              if (effectiveKeepaliveMs > 0) {
                const keepaliveText = isDeepOrTool ? '正在处理，请稍候…' : '还在思考中…';
                keepaliveTimer = setInterval(() => {
                  if (cancelled || handedOff || !ttsSessionOpen || signal?.aborted || device?.conn?.readyState !== 'open') {
                    stopKeepalive();
                    return;
                  }
                  device.conn.sendJson(buildTtsState('sentence_start', keepaliveText));
                }, effectiveKeepaliveMs);
                keepaliveTimer.unref?.();
              }
            }
          } else {
            // Cache miss: emit only emotion + background warmup (zero tts:start/stop state churn).
            void warmPhrase(phrase, { device, volume });
          }
        } catch (err) {
          logger?.debug?.(`[stackchan-gateway] thinking cue skipped: ${err?.message || err}`);
        } finally {
          if (!ttsSessionOpen) cleanupTurnSignal();
        }
      })();
    }, effectiveDelayMs);
    timer.unref?.();

    return {
      cancel,
      handoffTtsSession,
      async waitForIdle() {
        if (!playingPromise) return;
        try {
          await playingPromise;
        } catch {
          // Never propagate thinking cue errors to turn execution.
        }
      },
      fired: () => fired,
    };
  }

  return {
    getCacheSize,
    warmPhrase,
    warmUp,
    startTurnCue,
  };
}
