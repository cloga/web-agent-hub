/* Only the projected public timeline may drive Werewolf narration. */
(() => {
  'use strict';
  const MODERATOR_VOICE = 'multi_female_wenroushunv_v3_uranus_bigtts';
  const rate = (gr) => Number(gr.speedMs) >= 2800 ? 0.88 : Number(gr.speedMs) <= 900 ? 1.18 : 1;
  const key = (game, entry) => `${game.gameType === 'sandbox_rpg' ? 'sandbox' : 'ww'}:${game.gameId}:${entry.id}`;
  const CACHE_LIMIT = 3;

  const isPolicyError = (error) => window.GameAudioControls?.isPolicyError
    ? window.GameAudioControls.isPolicyError(error)
    : (error?.name === 'NotAllowedError' || error?.error === 'not-allowed');

  function cancelBrowserTts() {
    if (window.GameAudioControls?.cancelBrowserTts) {
      window.GameAudioControls.cancelBrowserTts();
      return;
    }
    try { window.speechSynthesis?.cancel?.(); } catch {}
  }

  function speakBrowserTts(options) {
    if (window.GameAudioControls?.speakBrowserTts) {
      return window.GameAudioControls.speakBrowserTts(options);
    }
    // Isolated VM fallback when game-audio-controls.js is not preloaded (e.g. werewolf-moderator.test.mjs).
    if (!window.speechSynthesis || typeof window.speechSynthesis.speak !== 'function'
      || typeof SpeechSynthesisUtterance === 'undefined') {
      options.onError?.('unsupported');
      return false;
    }
    try {
      const utterance = new SpeechSynthesisUtterance(String(options.text || ''));
      utterance.lang = options.lang || 'zh-CN';
      utterance.rate = options.rate ?? 1.08;
      if (options.preferVoicePattern && typeof options.preferVoicePattern.test === 'function'
        && typeof window.speechSynthesis.getVoices === 'function') {
        const voices = window.speechSynthesis.getVoices() || [];
        const voice = voices.find((v) => options.preferVoicePattern.test(v?.name || ''))
          || (/^zh/i.test(String(utterance.lang)) ? voices.find((v) => /^zh[-_]CN/i.test(v?.lang || '')) : null);
        if (voice) utterance.voice = voice;
      }
      if (typeof options.onStart === 'function') utterance.onstart = options.onStart;
      if (typeof options.onEnd === 'function') utterance.onend = options.onEnd;
      utterance.onerror = (error) => isPolicyError(error)
        ? options.onBlocked?.(error)
        : options.onError?.(error?.error || error?.name || 'synthesis-failed', error);
      window.speechSynthesis.speak(utterance);
      return true;
    } catch (error) {
      if (isPolicyError(error)) options.onBlocked?.(error);
      else options.onError?.(error?.name || error?.error || 'synthesis-failed', error);
      return false;
    }
  }

  function release(gr, entryKey) {
    const url = gr.ttsAudioCache.get(entryKey);
    if (url) URL.revokeObjectURL(url);
    gr.ttsAudioCache.delete(entryKey);
  }

  function prepare(gr, entry, valid) {
    if (gr.ttsAudioCache.has(entry.key)) return Promise.resolve(gr.ttsAudioCache.get(entry.key));
    gr.wwAudioRequests ||= new Map();
    if (gr.wwAudioRequests.has(entry.key)) return gr.wwAudioRequests.get(entry.key).promise;
    if (gr.ttsEnabledServer === false) return Promise.resolve(null);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const request = { controller };
    request.promise = (async () => {
      try {
        const response = await fetch(`/api/games/${encodeURIComponent(entry.gameId)}/tts`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: entry.text, seatId: entry.seatId, voice: entry.voice }),
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (!valid()) return null;
        if (response.status === 503) gr.ttsEnabledServer = false;
        if (!response.ok) {
          console.warn('[Werewolf audio] Server TTS unavailable; using browser speech. HTTP', response.status);
          return null;
        }
        const blob = await response.blob();
        if (!valid()) return null;
        while (gr.ttsAudioCache.size >= CACHE_LIMIT) {
          const victim = [...gr.ttsAudioCache.keys()].find((k) => k !== gr.ttsSpeakingKey);
          if (!victim) return null;
          release(gr, victim);
        }
        const url = URL.createObjectURL(blob);
        gr.ttsAudioCache.set(entry.key, url);
        return url;
      } catch (error) {
        if (valid()) console.warn('[Werewolf audio] Server TTS network failure; using browser speech.', error?.name || 'Error');
        return null;
      } finally {
        if (gr.wwAudioRequests.get(entry.key) === request) gr.wwAudioRequests.delete(entry.key);
      }
    })();
    gr.wwAudioRequests.set(entry.key, request);
    return request.promise;
  }

  function prewarm(gr, valid) {
    for (const entry of gr.ttsQueue.slice(1, 3)) prepare(gr, entry, valid);
  }

  function lookahead(gr, hooks) {
    const game = gr.wwRevealBatches?.at(-1)?.game || gr.activeGame;
    const latest = gr.wwRevealBatches?.at(-1);
    if (!gr.active || gr.view !== 'match' || !gr.autoPlay || !gr.ttsPlaying
      || !gr.wwAudioStarted || gr.ttsManualPlaying || gr.wwAudioPaused || gr.ttsNeedsGesture
      || !gr.voiceEnabled || gr.experienceMode !== 'voice' || gr.stepping || gr.loading
      || gr.wwStepFlight || (gr.wwRevealBatches?.length || 0) >= 2
      || (gr.wwRevealGame && !gr.wwRevealBatches?.length) || gr.wwNeedsSync || gr.failedTurn
      || (latest && !latest.keys.has(gr.ttsSpeakingKey))
      || !game || game.gameType === 'sandbox_rpg' || game.paused || game.isHumanTurn || game.phase === 'finished') return;
    hooks.step?.({ lookahead: true });
  }

  function accept(gr, game, hooks) {
    const newest = gr.wwRevealBatches?.at(-1)?.game || gr.activeGame;
    if (newest?.gameId === game.gameId && Number.isFinite(newest.revision)
      && Number.isFinite(game.revision) && game.revision <= newest.revision) return;
    if ((gr.wwRevealBatches?.length || 0) >= 2) {
      gr.wwNeedsSync = true;
      return;
    }
    if (!gr.voiceEnabled || gr.experienceMode !== 'voice') {
      gr.activeGame = game;
      enqueue(gr, game, hooks);
      return;
    }
    if (gr.wwAudioPaused) {
      if (typeof game.paused === 'boolean') gr.activeGame = { ...gr.activeGame, paused: game.paused };
      gr.wwNeedsSync = true;
      return;
    }
    if (typeof game.paused === 'boolean') gr.activeGame = { ...gr.activeGame, paused: game.paused };
    const entries = timeline(game).filter((entry) => !gr.ttsSpokenKeys.has(entry.key));
    if (!entries.length && !gr.ttsPlaying && !gr.ttsQueue.length) {
      gr.activeGame = game;
      return;
    }
    gr.wwRevealBatches ||= [];
    const keys = new Set(entries.map((entry) => entry.key));
    gr.wwRevealBatches.push({ game, keys,
      endKey: entries.at(-1)?.key || gr.ttsQueue.at(-1)?.key });
    gr.wwRevealGame = gr.wwRevealBatches[0].game;
    gr.wwRevealKeys ||= new Set();
    for (const entryKey of keys) gr.wwRevealKeys.add(entryKey);
    for (const entry of entries) {
      gr.ttsSpokenKeys.add(entry.key);
      gr.ttsQueue.push(entry);
    }
    drain(gr, hooks);
    const epoch = gr.wwAudioEpoch || 0;
    if (gr.ttsPlaying) prewarm(gr, () => !gr.wwAudioPaused && (gr.wwAudioEpoch || 0) === epoch);
  }

  function reveal(gr, entry) {
    if (!gr.wwRevealKeys?.has(entry.key)) return;
    const future = gr.wwRevealBatches.find((batch) => batch.keys.has(entry.key)).game;
    const publicLog = future.channels.public;
    const index = publicLog.findIndex((event) => key(future, event) === entry.key);
    const visible = publicLog.slice(0, index + 1);
    gr.wwRevealKeys.delete(entry.key);
    const ids = new Set(visible.map((event) => event.id));
    gr.activeGame = { ...gr.activeGame,
      channels: { ...gr.activeGame.channels, public: visible },
      speeches: (future.speeches || []).filter((speech) => ids.has(speech.id)) };
  }

  function timeline(game) {
    const speeches = new Map((game.speeches || []).map((s) => [s.id, s]));
    const entries = (game.channels?.public || [])
      .filter((e) => e.id && e.text && (game.gameType === 'sandbox_rpg'
        ? e.kind === 'moderator' || e.kind === 'speech'
        : e.kind === 'moderator' || speeches.has(e.id)))
      .map((e) => item(game, e, speeches.get(e.id)));
    return game.gameType === 'sandbox_rpg' ? entries.slice(-48) : entries;
  }

  function pruneSandbox(gr, game) {
    if (game?.gameType !== 'sandbox_rpg') return;
    const retained = new Set(timeline(game).map((entry) => entry.key));
    if (gr.ttsPlaying && gr.ttsSpeakingKey) retained.add(gr.ttsSpeakingKey);
    // Drop unplayed lines outside the server's retained window rather than accumulating a stale backlog.
    gr.ttsQueue = gr.ttsQueue.filter((entry) => retained.has(entry.key));
    gr.ttsSpokenKeys = new Set([...gr.ttsSpokenKeys].filter((key) => retained.has(key)));
    for (const [key, url] of gr.ttsAudioCache) {
      if (retained.has(key)) continue;
      URL.revokeObjectURL(url);
      gr.ttsAudioCache.delete(key);
    }
  }

  function item(game, entry, speech) {
    const moderator = entry.kind === 'moderator';
    const seat = (game.seats || []).find((s) => s.seatId === entry.seatId);
    return {
      ...speech, key: key(game, entry), gameId: game.gameId, text: entry.text,
      seatId: moderator ? '' : entry.seatId || speech?.seatId || '',
      voice: moderator ? MODERATOR_VOICE : speech?.voice || entry.voice || '',
      kind: moderator ? 'moderator' : 'ai', author: moderator
        ? game.gameType === 'sandbox_rpg' ? '导演' : '裁判'
        : seat?.name || seat?.label || speech?.seatLabel || '玩家',
      seatNumber: moderator ? 0 : seat?.seatNumber || speech?.seatNumber || 0,
    };
  }

  function seed(gr, game, { fresh = false } = {}) {
    gr.ttsSpokenKeys = new Set(fresh ? [] : timeline(game).map((e) => e.key));
    pruneSandbox(gr, game);
    gr.wwAudioPaused = false;
    gr.wwAudioError = '';
    gr.wwNeedsSync = false;
  }

  function enqueue(gr, game, hooks) {
    pruneSandbox(gr, game);
    for (const entry of timeline(game)) {
      if (gr.ttsSpokenKeys.has(entry.key)) continue;
      gr.ttsSpokenKeys.add(entry.key);
      if (gr.voiceEnabled && gr.experienceMode === 'voice') gr.ttsQueue.push(entry);
    }
    drain(gr, hooks);
  }

  function clearSpeaking(gr) {
    gr.ttsPlaying = false;
    gr.ttsManualPlaying = false;
    gr.wwAudioStarted = false;
    for (const field of ['SeatId', 'Key', 'Text', 'Author', 'Persona', 'Kind']) gr[`ttsSpeaking${field}`] = '';
    gr.ttsSpeakingSeatNumber = 0;
  }

  function stop(gr, { retain = false, clearCache = false } = {}) {
    gr.wwAudioEpoch = (gr.wwAudioEpoch || 0) + 1;
    gr.wwAudioPaused = true;
    if (gr.wwStepFlight || gr.wwActionFlight || gr.wwRevealGame) gr.wwNeedsSync = true;
    gr.wwStepAbort?.abort();
    gr.wwActionAbort?.abort();
    gr.wwViewAbort?.abort();
    const hiddenKeys = gr.wwRevealKeys;
    if (hiddenKeys) {
      gr.ttsQueue = gr.ttsQueue.filter((entry) => !hiddenKeys.has(entry.key));
      for (const entryKey of hiddenKeys) gr.ttsSpokenKeys.delete(entryKey);
    }
    gr.wwRevealGame = null;
    gr.wwRevealBatches = [];
    gr.wwRevealKeys = null;
    for (const request of gr.wwAudioRequests?.values() || []) request.controller?.abort();
    gr.wwAudioRequests?.clear();
    gr.wwAudioAbort?.abort();
    gr.wwAudioAbort = null;
    gr.wwAudioCancel?.();
    gr.wwAudioCancel = null;
    if (!retain) gr.ttsQueue = [];
    clearSpeaking(gr);
    gr.ttsNeedsGesture = false;
    gr.wwAudioError = '';
    try {
      if (gr.ttsAudioEl) {
        gr.ttsAudioEl.onended = null;
        gr.ttsAudioEl.onerror = null;
        gr.ttsAudioEl.pause();
        gr.ttsAudioEl.removeAttribute('src');
        gr.ttsAudioEl.load();
      }
    } catch {}
    cancelBrowserTts();
    if (clearCache || (gr.activeGame?.gameType !== 'sandbox_rpg' && gr.ttsAudioCache.size)) {
      for (const url of gr.ttsAudioCache.values()) URL.revokeObjectURL(url);
      gr.ttsAudioCache.clear();
    }
    pruneSandbox(gr, gr.activeGame);
  }

  async function play(gr, entry, hooks, valid) {
    let url = gr.ttsAudioCache.get(entry.key);
    if (!url && gr.ttsEnabledServer !== false) url = await prepare(gr, entry, valid);
    if (!valid()) return false;
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        gr.wwAudioCancel = null;
        resolve(ok);
      };
      const started = () => {
        if (!valid() || settled || gr.wwAudioStarted) return;
        gr.wwAudioStarted = true;
        gr.ttsSpeakingSeatId = entry.seatId;
        gr.ttsSpeakingText = entry.text;
        gr.ttsSpeakingAuthor = entry.author;
        gr.ttsSpeakingKind = entry.kind;
        gr.ttsSpeakingSeatNumber = entry.seatNumber;
        reveal(gr, entry);
        hooks.render();
        lookahead(gr, hooks);
      };
      gr.wwAudioCancel = () => done(false);
      const blocked = () => {
        if (valid()) gr.ttsNeedsGesture = true;
        done(false);
      };
      const failed = (code) => {
        if (!valid() || settled) return;
        console.warn('[Werewolf audio] Browser speech unavailable or failed.', code);
        gr.ttsNeedsGesture = false;
        gr.wwAudioError = '语音播放失败或浏览器不支持。请重试播报，或切换文字继续。';
        gr.wwAudioPaused = true;
        done(false);
      };
      const synthesize = () => {
        if (!valid() || settled) return;
        speakBrowserTts({
          text: entry.text,
          lang: 'zh-CN',
          rate: rate(gr),
          preferVoicePattern: entry.kind === 'moderator' ? /Xiaochen/i : null,
          onStart: started,
          onEnd: () => done(true),
          onBlocked: blocked,
          onError: (code) => failed(code),
        });
      };
      if (url) {
        const audio = hooks.audio();
        let fellBack = false;
        const mediaFailed = (error) => {
          if (!valid() || settled || fellBack) return;
          if (isPolicyError(error)) { blocked(); return; }
          fellBack = true;
          console.warn('[Werewolf audio] Audio playback/decode failed; using browser speech.');
          audio.onended = null;
          audio.onerror = null;
          audio.pause();
          gr.ttsAudioCache.delete(entry.key);
          URL.revokeObjectURL(url);
          synthesize();
        };
        audio.src = url;
        audio.playbackRate = rate(gr);
        audio.onended = () => done(true);
        audio.onerror = mediaFailed;
        try {
          const playback = audio.play();
          playback?.then(() => {
            if (valid()) gr.ttsNeedsGesture = false;
            started();
          }, mediaFailed);
        } catch (error) { mediaFailed(error); }
      } else {
        synthesize();
      }
    });
  }

  async function drain(gr, hooks) {
    if (gr.ttsPlaying || gr.ttsNeedsGesture || gr.wwAudioPaused || !gr.active || !gr.ttsQueue.length) return;
    const epoch = gr.wwAudioEpoch || 0;
    const valid = () => (gr.wwAudioEpoch || 0) === epoch && gr.active && !gr.wwAudioPaused;
    gr.ttsPlaying = true;
    try {
      while (valid() && gr.ttsQueue.length) {
        const entry = gr.ttsQueue[0];
        if (!gr.voiceEnabled && !entry.manual) break;
        gr.ttsManualPlaying = Boolean(entry.manual);
        gr.ttsSpeakingKey = entry.key;
        gr.wwAudioStarted = false;
        const playing = play(gr, entry, hooks, valid);
        prewarm(gr, valid);
        if (!await playing || !valid()) break;
        gr.ttsQueue.shift();
        release(gr, entry.key);
        while (gr.wwRevealBatches?.[0]?.endKey === entry.key) {
          gr.activeGame = gr.wwRevealBatches.shift().game;
          gr.wwRevealGame = gr.wwRevealBatches[0]?.game || null;
        }
      }
      if (valid() && !gr.ttsQueue.length && gr.wwRevealGame) {
        gr.activeGame = gr.wwRevealGame;
        gr.wwRevealGame = null;
        gr.wwRevealBatches = [];
        gr.wwRevealKeys = null;
      }
    } finally {
      if ((gr.wwAudioEpoch || 0) === epoch) {
        clearSpeaking(gr);
        pruneSandbox(gr, gr.activeGame);
        if (gr.active) { hooks.render(); hooks.schedule(); }
      }
    }
  }

  function unlock(gr, hooks) {
    gr.wwAudioPaused = false;
    gr.ttsNeedsGesture = false;
    gr.wwAudioError = '';
    // Cached HTML audio starts before the first await, inside the trusted click.
    drain(gr, hooks);
  }

  function replay(gr, gameId, entry, hooks) {
    if (gr.activeGame?.gameType === 'sandbox_rpg') {
      if (gr.activeGame.gameId !== gameId) return;
      const projected = (gr.activeGame.channels?.public || []).find((e) =>
        e.id === entry.id && (e.kind === 'moderator' || e.kind === 'speech'));
      if (!projected) return;
      entry = projected;
    }
    stop(gr);
    const game = gr.activeGame?.gameId === gameId ? gr.activeGame : { gameId };
    const speech = game.speeches?.find((s) => s.id === entry.id) || entry;
    gr.ttsQueue.push({ ...item(game, entry, speech), manual: true });
    unlock(gr, hooks);
  }

  window.WerewolfAudio = Object.freeze({ seed, enqueue, accept, lookahead, stop, drain, replay, unlock });
})();
