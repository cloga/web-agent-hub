import { STACKCHAN_MSG, encodeStackChanFrame, buildTtsState, buildEmotionMessage } from './protocol.mjs';
import { prepareDownlinkPackets, sendDownlinkAudio } from './audioCodec.mjs';
import { resolveFirmwareEmotion } from './deviceSpeaker.mjs';
import { cancelPhotoPose } from './photoPose.mjs';

export const DEFAULT_THINKING_CUE_DELAY_MS = 750;
export const DEFAULT_SLOW_PROGRESS_CUE_MS = 30_000;
export const DEFAULT_AUTO_LISTEN_SUPPRESS_MS = 120;
const MAX_CACHE_ENTRIES = 12;

export const SLOW_PROGRESS_CUE_PHRASE = '还在帮你查，稍等一下。';

export const THINKING_CUE_PHRASES = Object.freeze({
  normal: Object.freeze(['嗯，我想想。', '让我想一想。']),
  tool: Object.freeze(['好，我查一下。', '稍等，我想想。']),
});

export const TOOL_CUE_PHRASES = Object.freeze({
  web: '好，我帮你上网查一下。',
  photo: '好，我拍张照看看。',
  device: '我查一下设备状态。',
  generic: '稍等，我查一下。',
});

export const SILENT_TOOL_CUE_RE = /(?:handoff_to_chief|request_human_decision)/;

export function classifyToolCueCategory(ev) {
  const name = String(ev?.name || '').trim().toLowerCase();
  const label = String(ev?.label || '').trim().toLowerCase();
  const combined = `${name} ${label}`;
  if (SILENT_TOOL_CUE_RE.test(combined)) {
    return 'silent';
  }
  if (/(?:web_search|web_fetch|bing_search|search_web|fetch_url|搜索|上网|网页|新闻)/.test(combined)) {
    return 'web';
  }
  if (/(?:device_take_photo|take_photo|capture_photo|拍照|摄像头)/.test(combined)) {
    return 'photo';
  }
  if (['list_devices', 'smart_home_list', 'device_get_diagnostics'].includes(name)) return 'device';
  return 'generic';
}

function resolveDelayMs(raw) {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') {
    return DEFAULT_THINKING_CUE_DELAY_MS;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_THINKING_CUE_DELAY_MS;
  return num <= 0 ? 0 : Math.round(num);
}

export function resolveSlowProgressCueMs(raw) {
  if (raw === '' || raw === null || raw === undefined) {
    return DEFAULT_SLOW_PROGRESS_CUE_MS;
  }
  if (typeof raw === 'boolean') {
    return raw ? DEFAULT_SLOW_PROGRESS_CUE_MS : 0;
  }
  const trimmed = String(raw).trim().toLowerCase();
  if (!trimmed) return DEFAULT_SLOW_PROGRESS_CUE_MS;
  if (['0', 'false', 'off', 'none', 'no'].includes(trimmed)) return 0;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return DEFAULT_SLOW_PROGRESS_CUE_MS;
  if (num <= 0) return 0;
  return Math.max(50, Math.min(180_000, Math.round(num)));
}

export function resolveToolWaitCueMs(raw) {
  const ms = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return Number.isFinite(ms) && ms > 0 ? Math.max(50, Math.min(180_000, Math.round(ms))) : 0;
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
  downlinkPrebufferFrames = 5,
  delayMs = DEFAULT_THINKING_CUE_DELAY_MS,
  toolWaitCueMs = 0,
  slowProgressCueMs = DEFAULT_SLOW_PROGRESS_CUE_MS,
  enabled = false,
  toolCueEnabled = false,
  autoListenSuppressMs = DEFAULT_AUTO_LISTEN_SUPPRESS_MS,
  phrases = THINKING_CUE_PHRASES,
  logger = console,
} = {}) {
  const isEnabled = Boolean(enabled);
  const isToolCueEnabled = Boolean(toolCueEnabled);
  const effectiveDelayMs = resolveDelayMs(delayMs);
  const waitMs = resolveToolWaitCueMs(toolWaitCueMs);
  const effectiveSlowCueMs = resolveSlowProgressCueMs(slowProgressCueMs);
  const parsedSuppress = Number(autoListenSuppressMs);
  const safeSuppressMs = Number.isFinite(parsedSuppress) && parsedSuppress >= 0
    ? Math.min(DEFAULT_AUTO_LISTEN_SUPPRESS_MS, Math.round(parsedSuppress))
    : DEFAULT_AUTO_LISTEN_SUPPRESS_MS;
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

  function getSpeedKey() {
    return typeof speechProvider?.getSpeed === 'function' ? String(speechProvider.getSpeed() ?? 1) : '1';
  }

  function getPitchKey() {
    return typeof speechProvider?.getPitch === 'function' ? String(speechProvider.getPitch() ?? 0) : '0';
  }

  function makeCacheKey(phrase) {
    return `${getTtsProviderKey()}:${getVoiceKey()}:${getSpeedKey()}:${getPitchKey()}:${phrase}`;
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
    const allowWarm = (isEnabled && effectiveDelayMs > 0) || isToolCueEnabled || waitMs > 0 || effectiveSlowCueMs > 0;
    if (!clean || !allowWarm || !speechProvider?.configured || typeof speechProvider.synthesize !== 'function') {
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
    if (!speechProvider?.configured) return Promise.resolve([]);
    const targets = [];
    if (isEnabled && effectiveDelayMs > 0) {
      if (normalPhrases[0]) targets.push(normalPhrases[0]);
      if (toolPhrases[0]) targets.push(toolPhrases[0]);
    }
    if (isToolCueEnabled || waitMs) {
      targets.push(...Object.values(TOOL_CUE_PHRASES));
    }
    const unique = Array.from(new Set(targets));
    if (unique.length === 0) return Promise.resolve([]);
    return Promise.allSettled(unique.map((phrase) => warmPhrase(phrase, { device, volume })));
  }

  function startTurnCue({
    device,
    signal = null,
    volume = null,
    isDeepOrTool = false,
    shouldCancel = null,
    onBeforeSpeak = null,
    allowPlayback = true,
  } = {}) {
    const timerActive = isEnabled && effectiveDelayMs > 0;
    const slowCueActive = effectiveSlowCueMs > 0;
    if (!allowPlayback || (!timerActive && !isToolCueEnabled && !waitMs && !slowCueActive) || !device || device?.conn?.readyState !== 'open' || signal?.aborted) {
      return {
        cancel() {},
        triggerToolCue() { return false; },
        waitForIdle: () => Promise.resolve(),
        fired: () => false,
      };
    }

    let cancelled = false;
    let fired = false;
    let sentStart = false;
    let sentStop = false;
    let cueEpoch = null;
    let playingPromise = null;
    let timer = null;
    let slowTimer = null;
    let waitTimer = null;
    const activeTools = new Map();
    const cueAbort = new AbortController();

    const cleanupTurnSignal = () => {
      signal?.removeEventListener?.('abort', onTurnAbort);
    };

    const markPostCueAutoListenSuppress = (windowMs = safeSuppressMs) => {
      const effectiveMs = Math.max(0, Number(windowMs) || 0);
      if (effectiveMs > 0 && device && !signal?.aborted) {
        const until = Date.now() + effectiveMs;
        device.suppressAutoListenUntil = Math.max(Number(device.suppressAutoListenUntil) || 0, until);
      }
    };

    const emitStopOnce = ({ includeSentenceEnd = false, phrase = '' } = {}) => {
      if (!sentStart || sentStop) return;
      sentStop = true;
      if (device?.conn?.readyState !== 'open') return;
      if (cueEpoch !== null && Number(device?.audioEpoch || 0) !== cueEpoch) return;
      if (includeSentenceEnd && phrase) {
        device.conn.sendJson(buildTtsState('sentence_end', phrase));
      }
      markPostCueAutoListenSuppress();
      device.conn.sendJson(buildTtsState('stop'));
    };

    const playPhrase = (phrase, { allowOnDemandSynth = false, bubbleText = '' } = {}) => {
      const key = makeCacheKey(phrase);
      playingPromise = (async () => {
        try {
          if (cancelled || cueAbort.signal.aborted || signal?.aborted || device?.conn?.readyState !== 'open') {
            return;
          }
          let packets = cache.get(key);
          if ((!Array.isArray(packets) || packets.length === 0) && allowOnDemandSynth) {
            // A cancelled transition must not hold up the real reply on a cold synthesis.
            packets = await Promise.race([warmPhrase(phrase, { device, volume }),
              new Promise((resolve) => cueAbort.signal.addEventListener('abort', () => resolve(null), { once: true }))]);
          }
          if (cancelled || cueAbort.signal.aborted || signal?.aborted || device?.conn?.readyState !== 'open') {
            return;
          }
          cancelPhotoPose(device);
          device.conn.sendJson(buildEmotionMessage(resolveFirmwareEmotion('thinking', device)));
          if (Array.isArray(packets) && packets.length > 0) {
            try {
              if (cancelled || cueAbort.signal.aborted || signal?.aborted || device?.conn?.readyState !== 'open') {
                return;
              }
              try { onBeforeSpeak?.(); } catch { /* ignore */ }
              sentStart = true;
              cueEpoch = (Number(device.audioEpoch) || 0) + 1;
              device.audioEpoch = cueEpoch;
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
                expectedAudioEpoch: cueEpoch,
                signal: cueAbort.signal,
                drain: true,
                logger,
              });
            } finally {
              emitStopOnce({
                includeSentenceEnd: !cancelled && !cueAbort.signal.aborted && !signal?.aborted,
                phrase,
              });
            }
          } else if (bubbleText) {
            try { onBeforeSpeak?.(); } catch { /* ignore */ }
            device.conn.sendJson(buildTtsState('start'));
            device.conn.sendJson(buildTtsState('sentence_start', bubbleText));
            device.conn.sendJson(buildTtsState('stop'));
            if (!allowOnDemandSynth) {
              void warmPhrase(phrase, { device, volume });
            }
          }
        } catch (err) {
          logger?.debug?.(`[stackchan-gateway] thinking cue skipped: ${err?.message || err}`);
        } finally {
          cleanupTurnSignal();
        }
      })();
    };

    const clearTimers = () => {
      clearTimeout(timer);
      clearTimeout(waitTimer);
      clearTimeout(slowTimer);
      timer = waitTimer = slowTimer = null;
    };

    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      clearTimers();
      cleanupTurnSignal();
      if (!cueAbort.signal.aborted) {
        cueAbort.abort(new Error('Thinking cue cancelled'));
      }
      emitStopOnce();
    };

    const triggerToolCue = (ev) => {
      if (cancelled || fired || signal?.aborted || shouldCancel?.() || device?.conn?.readyState !== 'open') {
        return false;
      }
      const phase = String(ev?.phase || '').trim().toLowerCase();
      const id = ev?.ordinal ?? ev?.id;
      const key = id ?? ev?.name;
      if (phase === 'finish') {
        // The Hub's activeCount includes silent tools that must not keep a cue alive.
        if (waitMs && activeTools.has(key)) {
          const remaining = activeTools.get(key) - 1;
          if (remaining) activeTools.set(key, remaining);
          else activeTools.delete(key);
          // Only the short cue tracks active tools. The turn can still be waiting for a reply.
          if (!activeTools.size) {
            clearTimeout(waitTimer);
            waitTimer = null;
          }
        }
        return false;
      }
      const category = classifyToolCueCategory(ev);
      if (waitMs && (phase === 'start' || ev?.name)) {
        clearTimeout(timer);
        timer = null;
      }
      if (!category || category === 'silent') return false;
      const speak = (phrase, bubbleText = '') => {
        clearTimers();
        if (cancelled || fired || signal?.aborted || shouldCancel?.() || device?.conn?.readyState !== 'open') {
          cleanupTurnSignal();
          return;
        }
        fired = true;
        playPhrase(phrase, { allowOnDemandSynth: true, bubbleText });
      };
      const phrase = TOOL_CUE_PHRASES[category] || TOOL_CUE_PHRASES.generic;
      if (waitMs) {
        if (phase !== 'start' && !ev?.name) return false;
        activeTools.set(key, id == null ? (activeTools.get(key) || 0) + 1 : 1);
        if (!waitTimer) {
          waitTimer = setTimeout(() => speak(phrase), waitMs);
          waitTimer.unref?.();
        }
      } else if (isToolCueEnabled) {
        speak(phrase);
        return true;
      }
      if (slowCueActive && !slowTimer) {
        slowTimer = setTimeout(() => speak(SLOW_PROGRESS_CUE_PHRASE, '还在帮你查，稍等…'), effectiveSlowCueMs);
        slowTimer.unref?.();
      }
      return false;
    };

    const onTurnAbort = () => cancel();
    signal?.addEventListener?.('abort', onTurnAbort, { once: true });

    if (timerActive) {
      timer = setTimeout(() => {
        timer = null;
        if (cancelled || fired || signal?.aborted || shouldCancel?.() || device?.conn?.readyState !== 'open') {
          cleanupTurnSignal();
          return;
        }
        fired = true;
        const pool = isDeepOrTool ? toolPhrases : normalPhrases;
        const phrase = isDeepOrTool
          ? pool[toolCursor++ % pool.length]
          : pool[normalCursor++ % pool.length];
        const bubbleText = isDeepOrTool ? '好，我查一下…' : '正在想…';
        playPhrase(phrase, { allowOnDemandSynth: false, bubbleText });
      }, effectiveDelayMs);
      timer.unref?.();
    }

    return {
      cancel,
      triggerToolCue,
      setDeepThinking(active) { isDeepOrTool = active; },
      async waitForIdle() {
        if (!playingPromise) return;
        try {
          await playingPromise;
        } catch {
          // Never propagate thinking cue errors to turn execution.
        }
      },
      fired: () => fired,
      playing: () => sentStart && !sentStop,
    };
  }

  return {
    toolWaitCueMs: waitMs,
    slowProgressCueMs: effectiveSlowCueMs,
    getCacheSize,
    warmPhrase,
    warmUp,
    startTurnCue,
  };
}
