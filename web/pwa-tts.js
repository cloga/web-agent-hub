(() => {
  'use strict';

  const FIRST_CHUNK_MAX_CHARS = 220;
  const NEXT_CHUNK_MAX_CHARS = 1000;
  const MAX_PROSE_CHARS = 12000;
  const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
  const TTS_TIMEOUT_MS = 20000;

  function isEscaped(text, index) {
    let start = index;
    while (text[start - 1] === '\\') start -= 1;
    return (index - start) % 2 === 1;
  }

  function fallbackMatchFence(line) {
    const match = line.match(/^([ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/);
    return match?.[2][0] === '`' && match[3].includes('`') ? null : match;
  }

  function fallbackFenceClose(fence) {
    return new RegExp(`^\\s*${fence[2][0]}{${fence[2].length},}\\s*$`);
  }

  function fallbackInlineCodeSpans(text) {
    const spans = new Map();
    if (!text.includes('`')) return spans;
    const runs = [...text.matchAll(/`+/g)].map(({ 0: ticks, index }) => ({ index, length: ticks.length }));
    const nextByLength = new Map();
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const run = runs[i];
      run.opening = run.index + Number(isEscaped(text, run.index));
      run.close = nextByLength.get(run.index + run.length - run.opening);
      nextByLength.set(run.length, run.index);
    }
    let end = 0;
    for (const { index, length, opening, close } of runs) {
      if (index < end || close === undefined) continue;
      const openEnd = index + length;
      end = close + openEnd - opening;
      spans.set(opening, { openEnd, close, end });
    }
    return spans;
  }

  function formatInlineCodeForSpeech(inner) {
    const text = String(inner || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 48) return ' ';
    if (/[\x60\\<>]/.test(text)) return ' ';
    if (/(?:https?:\/\/|www\.)/i.test(text)) return ' ';
    if (/[{}\[\];=]|=>|&&|\|\||!=|<=|>=/.test(text)) return ' ';
    if (/^[a-z]:\//i.test(text) || /^\/(?:home|Users|var|etc|tmp|opt|usr)\//i.test(text)) return ' ';
    if (/\b[a-f0-9]{16,}\b/i.test(text) || /(?:^|[_-])[0-9]{10,}(?:[_-]|$)/.test(text)) return ' ';
    if (/\([^)]{1,}\)/.test(text)) return ' ';
    const spoken = text
      .replace(/\(\)\s*$/, '')
      .replace(/_/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return spoken ? ` ${spoken} ` : ' ';
  }

  function formatInlineCodeSpans(text) {
    const getSpans = window.HubMarkdownRender?.inlineCodeSpans || fallbackInlineCodeSpans;
    const spans = getSpans(text);
    if (!spans.size) return text;
    const out = [];
    let cursor = 0;
    for (const [opening, { openEnd, close, end }] of spans) {
      if (opening > cursor) out.push(text.slice(cursor, opening));
      out.push(formatInlineCodeForSpeech(text.slice(openEnd, close)));
      cursor = end;
    }
    if (cursor < text.length) out.push(text.slice(cursor));
    return out.join('');
  }

  function stripMarkdownLinks(text) {
    const readDest = window.HubMarkdownRender?.readMarkdownDestination;
    let out = '';
    let i = 0;
    while (i < text.length) {
      const isImg = text[i] === '!' && text[i + 1] === '[';
      const isLink = !isImg && text[i] === '[';
      if (isImg || isLink) {
        const labelStart = i + (isImg ? 2 : 1);
        const closeBracket = text.indexOf(']', labelStart);
        if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
          const destStart = closeBracket + 2;
          const dest = readDest ? readDest(text, destStart) : null;
          const nextIdx = dest ? dest.next : (() => {
            const closeParen = text.indexOf(')', destStart);
            return closeParen !== -1 ? closeParen + 1 : -1;
          })();
          if (nextIdx !== -1) {
            out += isImg ? ' ' : formatInlineCodeSpans(text.slice(labelStart, closeBracket));
            i = nextIdx;
            continue;
          }
        }
      }
      out += text[i];
      i += 1;
    }
    return out;
  }

  function stripBareUrls(text) {
    const trimUrl = window.HubMarkdownRender?.trimBareUrl;
    return text.replace(/\b(?:https?:\/\/|www\.)[^\s<>()[\]"'`\\\x00-\x1f\x7f\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi, (match) => {
      if (typeof trimUrl === 'function') {
        const core = trimUrl(match);
        return match.slice(core.length) || ' ';
      }
      return ' ';
    });
  }

  function extractSpeechText(content) {
    const raw = String(content || '').replace(/\r\n?/g, '\n');
    if (!raw.trim()) return '';
    const matchFence = window.HubMarkdownRender?.matchMarkdownFence || fallbackMatchFence;
    const fenceClose = window.HubMarkdownRender?.markdownFenceClose || fallbackFenceClose;

    const proseLines = [];
    let activeCloseRe = null;
    for (const line of raw.split('\n')) {
      const unquoted = line.replace(/^(?:[ \t]*>[ \t]?)+/, '');
      if (activeCloseRe) {
        if (activeCloseRe.test(unquoted)) activeCloseRe = null;
        continue;
      }
      const fence = matchFence(unquoted);
      if (fence) {
        activeCloseRe = fenceClose(fence);
        continue;
      }
      if (/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/.test(unquoted)) continue;
      proseLines.push(unquoted);
    }

    let cleaned = formatInlineCodeSpans(proseLines.join('\n'));
    cleaned = stripMarkdownLinks(cleaned);
    cleaned = cleaned.replace(/<https?:\/\/[^>\s]+>/gi, ' ');
    cleaned = stripBareUrls(cleaned);
    cleaned = cleaned
      .replace(/<\/?[a-z][\w:-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi, ' ')
      .replace(/^[ \t]*(?:#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+)/gm, '')
      .replace(/[*_~|]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/\s+([。！？，；：、）（】【])/g, '$1')
      .replace(/([（【，。！？；：、])\s+/g, '$1')
      .trim();
    return cleaned;
  }

  function avoidSplitSurrogate(str, end) {
    if (end > 0 && end < str.length && /[\uD800-\uDBFF]/.test(str[end - 1])) return end - 1;
    return end;
  }

  function pickBreakIndex(remaining, maxLen, minSentenceIdx) {
    const hardEnd = avoidSplitSurrogate(remaining, maxLen);
    const slice = remaining.slice(0, hardEnd);
    const sentenceHits = [...slice.matchAll(/[。！？!?；;]\s*|[.]\s+/g)];
    const lastSentence = sentenceHits.at(-1);
    if (lastSentence && lastSentence.index + lastSentence[0].length >= minSentenceIdx) {
      return avoidSplitSurrogate(remaining, lastSentence.index + lastSentence[0].length);
    }
    const softHits = [...slice.matchAll(/[，,、：:]\s*|\s+/g)];
    const lastSoft = softHits.at(-1);
    if (lastSoft && lastSoft.index + lastSoft[0].length >= minSentenceIdx) {
      return avoidSplitSurrogate(remaining, lastSoft.index + lastSoft[0].length);
    }
    return hardEnd;
  }

  function splitSpeechChunks(text) {
    const chunks = [];
    let remaining = String(text || '').trim();
    while (remaining.length > 0) {
      const isFirst = chunks.length === 0;
      const limit = isFirst ? FIRST_CHUNK_MAX_CHARS : NEXT_CHUNK_MAX_CHARS;
      if (remaining.length <= limit) {
        chunks.push(remaining);
        break;
      }
      const minIdx = isFirst ? 60 : 450;
      const cut = Math.max(1, pickBreakIndex(remaining, limit, minIdx));
      const piece = remaining.slice(0, cut).trim();
      if (piece) chunks.push(piece);
      remaining = remaining.slice(cut).trim();
    }
    return chunks;
  }

  function create(options) {
    const getContext = options.getContext;
    const fetchImpl = options.fetchImpl || window.fetch.bind(window);
    const createAudio = options.createAudio || (() => new window.Audio());
    const createUrl = options.createObjectURL || ((blob) => URL.createObjectURL(blob));
    const revokeUrl = options.revokeObjectURL || ((url) => URL.revokeObjectURL(url));
    const keyOf = (ctx) => JSON.stringify([ctx?.memberId || '', ctx?.sessionId || '']);
    const messageKey = (msg) => String(msg?.messageId || msg?.turnId || '');

    let contextKey = keyOf(getContext());
    let sequence = 0;
    let audio = null;
    let audioUrl = '';
    let detachAudioListeners = null;
    let rejectPlayback = null;
    let resumePlayback = null;
    let seenIds = new Set();
    let baselineInitialized = false;
    let autoErrorBlocked = false;
    let lastMessages = [];
    const activeControllers = new Set();

    const state = { phase: 'idle', error: '', messageId: '', provider: '', autoRead: false };
    const notify = () => options.onState?.({ ...state });
    const setState = (patch) => { Object.assign(state, patch); notify(); };
    const abortError = () => Object.assign(new Error('Speech cancelled'), { name: 'AbortError' });
    const isCurrent = (token) => token === sequence && contextKey === keyOf(getContext()) && Boolean(getContext()?.memberId);

    function ensureAudio() {
      if (!audio) audio = createAudio();
      return audio;
    }

    function releaseAudio({ keepElement = true } = {}) {
      if (detachAudioListeners) {
        const detach = detachAudioListeners;
        detachAudioListeners = null;
        detach();
      }
      if (audio) {
        audio.pause();
        if (typeof audio.removeAttribute === 'function') audio.removeAttribute('src');
        else audio.src = '';
        if (typeof audio.load === 'function') audio.load();
        if (!keepElement) audio = null;
      }
      if (audioUrl) { revokeUrl(audioUrl); audioUrl = ''; }
      if (rejectPlayback) {
        const stop = rejectPlayback;
        rejectPlayback = null;
        resumePlayback = null;
        stop(abortError());
      }
    }

    function abortAllRequests() {
      for (const ctrl of [...activeControllers]) {
        try { ctrl.abort(); } catch {}
      }
      activeControllers.clear();
    }

    function recordVisibleIds(list) {
      for (const msg of list) {
        const id = messageKey(msg);
        if (id) seenIds.add(id);
      }
    }

    function cancel() {
      sequence += 1;
      abortAllRequests();
      releaseAudio({ keepElement: true });
      recordVisibleIds(lastMessages);
      setState({ phase: 'idle', error: '', messageId: '', provider: '' });
    }

    function reset() {
      sequence += 1;
      abortAllRequests();
      releaseAudio({ keepElement: false });
      contextKey = '';
      seenIds = new Set();
      baselineInitialized = false;
      autoErrorBlocked = false;
      lastMessages = [];
      setState({ phase: 'idle', error: '', messageId: '', provider: '', autoRead: false });
    }

    function markSyncing() {
      baselineInitialized = false;
    }

    function sync() {
      const ctx = getContext() || {};
      const nextKey = keyOf(ctx);
      if (!ctx.memberId) {
        if (contextKey || state.autoRead || state.phase !== 'idle' || state.error) reset();
        return ctx;
      }
      if (nextKey !== contextKey) {
        sequence += 1;
        abortAllRequests();
        releaseAudio({ keepElement: true });
        contextKey = nextKey;
        seenIds = new Set();
        baselineInitialized = false;
        autoErrorBlocked = false;
        lastMessages = [];
        setState({ phase: 'idle', error: '', messageId: '', provider: '', autoRead: false });
      } else if (!ctx.canRead && state.phase !== 'idle') {
        cancel();
      }
      return ctx;
    }

    function begin(phase, messageId) {
      sequence += 1;
      abortAllRequests();
      releaseAudio();
      setState({ phase, error: '', messageId, provider: '' });
      return sequence;
    }

    function reportError(err, token) {
      if (token !== sequence || contextKey !== keyOf(getContext())) return false;
      setState({ phase: 'idle', error: err?.message || 'Azure 语音合成失败，请重试。' });
      return false;
    }

    async function synthesizeChunk(text, token) {
      const controller = new AbortController();
      activeControllers.add(controller);
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, TTS_TIMEOUT_MS);
      try {
        const res = await fetchImpl('/api/speech/tts', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, provider: 'azure', fallback: false, featureTag: 'pwa_tts' }),
        });
        if (!isCurrent(token)) throw abortError();
        if (!res.ok) {
          const data = await res.json().catch(() => null);
          const detail = [data?.error || `Azure TTS 请求失败（HTTP ${res.status}）`, data?.hint || ''].filter(Boolean).join(' · ');
          throw new Error(detail);
        }
        const blob = await res.blob();
        if (!isCurrent(token)) throw abortError();
        if (!blob || !blob.size || blob.size > MAX_AUDIO_BYTES || !String(blob.type || '').toLowerCase().startsWith('audio/')) {
          throw new Error('Azure TTS 返回了无效音频。');
        }
        return { blob, provider: res.headers?.get?.('x-speech-provider') || 'azure' };
      } catch (err) {
        if (timedOut) throw new Error('Azure TTS 请求超时，请重试。');
        throw err;
      } finally {
        clearTimeout(timer);
        activeControllers.delete(controller);
      }
    }

    function playUrl(url, token, onStarted) {
      const player = ensureAudio();
      if (detachAudioListeners) {
        const detach = detachAudioListeners;
        detachAudioListeners = null;
        detach();
      }
      player.src = url;
      return new Promise((resolve, reject) => {
        const detachOnly = () => {
          player.removeEventListener('ended', onEnded);
          player.removeEventListener('error', onError);
          if (detachAudioListeners === detachOnly) detachAudioListeners = null;
        };
        const cleanup = () => {
          detachOnly();
          if (rejectPlayback === stop) { rejectPlayback = null; resumePlayback = null; }
        };
        const onEnded = () => { cleanup(); resolve(); };
        const onError = () => { cleanup(); reject(new Error('音频播放失败，请重试。')); };
        const stop = (err) => { cleanup(); reject(err); };
        detachAudioListeners = detachOnly;
        rejectPlayback = stop;
        player.addEventListener('ended', onEnded);
        player.addEventListener('error', onError);

        const attempt = async () => {
          try {
            await player.play();
            if (!isCurrent(token)) return false;
            setState({ phase: 'playing', error: '' });
            onStarted?.();
            return true;
          } catch (err) {
            if (!isCurrent(token)) return false;
            if (err?.name === 'NotAllowedError') {
              setState({ phase: 'blocked', error: '浏览器阻止了自动播放，请点击「播放语音」。' });
              return false;
            }
            stop(err);
            return false;
          }
        };
        resumePlayback = attempt;
        void attempt();
      });
    }

    async function speak(message, { automatic = false } = {}) {
      const ctx = sync();
      const id = messageKey(message);
      if (!automatic) {
        autoErrorBlocked = false;
        recordVisibleIds(lastMessages);
      }
      if (id) seenIds.add(id);
      const token = begin('preparing', id);
      let prefetched = null;

      try {
        if (!ctx.memberId || !ctx.canRead) throw new Error('当前会话无法朗读。');
        const prose = extractSpeechText(message?.content);
        if (!prose) throw new Error('此条消息没有可朗读的正文（代码块和链接不朗读）。');
        if (prose.length > MAX_PROSE_CHARS) throw new Error(`朗读正文超过 ${MAX_PROSE_CHARS} 字，请选择较短的回复。`);

        const chunks = splitSpeechChunks(prose);
        for (let i = 0; i < chunks.length; i += 1) {
          if (!isCurrent(token)) return false;
          setState({ phase: 'preparing' });
          const synthesized = prefetched ? await prefetched : await synthesizeChunk(chunks[i], token);
          prefetched = null;
          if (!isCurrent(token)) return false;

          audioUrl = createUrl(synthesized.blob);
          setState({ provider: synthesized.provider || 'azure' });

          const startNextPrefetch = () => {
            if (i + 1 < chunks.length && !prefetched && isCurrent(token)) {
              prefetched = synthesizeChunk(chunks[i + 1], token);
              prefetched.catch(() => {});
            }
          };

          await playUrl(audioUrl, token, startNextPrefetch);
          if (!isCurrent(token)) return false;
          releaseAudio();
        }

        setState({ phase: 'idle', messageId: '', error: '' });
        processAutoRead();
        return true;
      } catch (err) {
        if (prefetched) prefetched.catch(() => {});
        if (isCurrent(token)) {
          if (automatic) autoErrorBlocked = true;
          abortAllRequests();
          releaseAudio();
          reportError(err, token);
        }
        return false;
      }
    }

    function processAutoRead() {
      if (!state.autoRead || autoErrorBlocked || state.phase !== 'idle' || !getContext()?.canRead) return;
      const next = lastMessages.find((msg) => {
        const id = messageKey(msg);
        return id && !seenIds.has(id) && Boolean(extractSpeechText(msg.content));
      });
      if (!next) return;
      seenIds.add(messageKey(next));
      void speak(next, { automatic: true });
    }

    function observe(messages, { ready = true } = {}) {
      sync();
      lastMessages = Array.isArray(messages) ? messages.filter((m) => Boolean(messageKey(m))) : [];
      if (!ready) {
        recordVisibleIds(lastMessages);
        baselineInitialized = false;
        return;
      }
      if (!baselineInitialized) {
        recordVisibleIds(lastMessages);
        baselineInitialized = true;
        return;
      }
      if (!state.autoRead) {
        recordVisibleIds(lastMessages);
        return;
      }
      processAutoRead();
    }

    function setAutoRead(enabled, messages = lastMessages, { ready = true } = {}) {
      sync();
      if (Array.isArray(messages)) lastMessages = messages.filter((m) => Boolean(messageKey(m)));
      recordVisibleIds(lastMessages);
      baselineInitialized = Boolean(ready);
      autoErrorBlocked = false;
      setState({ autoRead: Boolean(enabled), ...(enabled ? { error: '' } : {}) });
    }

    return {
      speak,
      cancel,
      reset,
      markSyncing,
      sync,
      observe,
      setAutoRead,
      resume: () => (resumePlayback ? resumePlayback() : Promise.resolve(false)),
      getState: () => ({ ...state }),
    };
  }

  window.HubPwaTts = { create, extractSpeechText, splitSpeechChunks };
})();
