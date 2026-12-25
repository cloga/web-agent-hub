(function (root) {
  'use strict';

  function createInitialState() {
    return {
      active: false,
      view: 'lobby',
      activeGameType: 'undercover',
      expandedGameTypes: new Set(),
      catalog: [
        { gameType: 'undercover', name: '谁是卧底', available: true },
        { gameType: 'werewolf', name: '九人狼人杀', available: true },
        { gameType: 'sandbox_rpg', name: '角色扮演沙盒', available: true },
        { gameType: 'cabin_auction', name: '山顶木屋拍卖', available: true },
      ],
      games: [],
      gamesLoaded: false,
      agents: [],
      personas: [],
      activeGame: null,
      spectatorViewMode: 'blind',
      autoPlay: false,
      speedMs: 1800,
      stepping: false,
      loading: false,
      wordVisible: false,
      selectedVoteTargetId: '',
      setupPlayMode: 'spectate',
      setupWordMode: 'random',
      setupCivilianWord: '',
      setupUndercoverWord: '',
      lastPresetWordPairIdx: -1,
      setupSeatCount: 4,
      setupUndercoverCount: 1,
      setupLineupMode: 'random',
      setupCustomSeats: [],
      autoPlayTimer: null,
      ttsEnabledServer: true,
      experienceMode: (() => {
        try {
          const saved = localStorage.getItem('hub_game_mode_v1');
          if (saved === 'voice' || saved === 'text') return saved;
          const legacyVoice = localStorage.getItem('hub_game_voice_v1');
          if (legacyVoice === '0') return 'text';
          return 'voice';
        } catch {
          return 'voice';
        }
      })(),
      voiceEnabled: (() => {
        try {
          const saved = localStorage.getItem('hub_game_mode_v1');
          if (saved === 'voice' || saved === 'text') return saved === 'voice';
          return localStorage.getItem('hub_game_voice_v1') !== '0';
        } catch {
          return true;
        }
      })(),
      voiceLogExpanded: false,
      ttsPlaying: false,
      ttsManualPlaying: false,
      ttsSpeakingSeatId: '',
      ttsSpeakingKey: '',
      ttsSpeakingText: '',
      ttsSpeakingAuthor: '',
      ttsSpeakingPersona: '',
      ttsSpeakingKind: '',
      ttsSpeakingSeatNumber: 0,
      ttsQueue: [],
      ttsSpokenKeys: new Set(),
      ttsAudioCache: new Map(),
      ttsAudioEl: null,
      ttsNeedsGesture: false,
      error: '',
    };
  }

  function defaultSyncGameQuery(gameKey) {
    const key = String(gameKey || '').trim();
    if (!key) return;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get('game') !== key || url.searchParams.has('session')) {
        url.searchParams.set('game', key);
        url.searchParams.delete('session');
        url.searchParams.delete('msg');
        url.searchParams.delete('turn');
        url.searchParams.delete('host');
        url.searchParams.delete('ext');
        window.history.replaceState({}, '', url.pathname + url.search + url.hash);
      }
    } catch {}
  }

  function GameRoomController(deps) {
    const {
      state,
      els,
      api,
      clearPendingReplyTo,
      embedMode,
      renderSessions,
      syncGameQuery = defaultSyncGameQuery,
    } = deps || {};

    /* ===== Agent Game Room Controller & Mobile-First Renderer ===== */
    function queueGameViewRefresh(payload) {
      const gr = state.gameRoom;
      if (!gr?.active || gr.view !== 'match' || !['werewolf', 'sandbox_rpg'].includes(gr.activeGame?.gameType)
        || payload?.gameId !== gr.activeGame.gameId
        || !Number.isFinite(payload.revision) || payload.revision <= gr.activeGame.revision) return;
      gr.pendingGameRefresh = {
        gameId: payload.gameId,
        revision: Math.max(payload.revision,
          gr.pendingGameRefresh?.gameId === payload.gameId ? gr.pendingGameRefresh.revision : 0),
      };
      if (gr.gameRefreshTimer || gr.gameRealtimeRefreshing) return;
      const refresh = async () => {
        gr.gameRefreshTimer = null;
        const pending = gr.pendingGameRefresh;
        if (!pending) return;
        if (!gr.active || gr.view !== 'match' || gr.activeGame?.gameId !== pending.gameId
          || pending.revision <= gr.activeGame.revision) {
          gr.pendingGameRefresh = null;
          return;
        }
        if (gr.stepping || gr.loading || gr.sandboxActions || gr.ttsPlaying || gr.wwRevealGame
          || (gr.voiceEnabled && gr.experienceMode === 'voice' && gr.wwAudioPaused)) {
          gr.gameRefreshTimer = setTimeout(refresh, 200);
          return;
        }
        const mode = gr.spectatorViewMode || 'blind';
        const epoch = gr.wwAudioEpoch || 0;
        const view = gr.activeGame.playMode === 'play' ? 'auto' : mode;
        gr.gameRealtimeRefreshing = true;
        try {
          const data = await api(`/api/games/${encodeURIComponent(pending.gameId)}?view=${encodeURIComponent(view)}`);
          if (gr.active && gr.view === 'match' && gr.activeGame?.gameId === pending.gameId
            && !gr.stepping && !(gr.voiceEnabled && gr.experienceMode === 'voice' && gr.wwAudioPaused)
            && (gr.wwAudioEpoch || 0) === epoch
            && (gr.spectatorViewMode || 'blind') === mode
            && data.game?.revision >= gr.activeGame.revision) {
            if (data.game.gameType === 'sandbox_rpg') {
              acceptSandboxGame(data.game, pending.gameId);
            } else if (gr.voiceEnabled && gr.experienceMode === 'voice') {
              window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
            } else {
              gr.activeGame = data.game;
              enqueueGameTtsForDiff(data.game);
            }
            renderGameRoom();
            scheduleGameAutoPlay();
          }
        } catch {
          gr.pendingGameRefresh = null;
        } finally {
          gr.gameRealtimeRefreshing = false;
          if (gr.pendingGameRefresh) gr.gameRefreshTimer = setTimeout(refresh, 200);
        }
      };
      gr.gameRefreshTimer = setTimeout(refresh, 150);
    }

    function clearGameAutoPlayTimer() {
      if (!state.gameRoom) return;
      if (state.gameRoom.autoPlayTimer) {
        clearTimeout(state.gameRoom.autoPlayTimer);
        state.gameRoom.autoPlayTimer = null;
      }
    }

    function pauseGameAutoPlay() {
      if (!state.gameRoom) return;
      state.gameRoom.autoPlay = false;
      clearGameAutoPlayTimer();
      if (['werewolf', 'sandbox_rpg'].includes(state.gameRoom.activeGame?.gameType)) {
        window.WerewolfAudio.stop(state.gameRoom, { retain: true });
      }
    }

    function werewolfAudioHooks() {
      return { audio: ensureGameAudioEl, render: renderGameRoom,
        schedule: scheduleGameAutoPlay, step: triggerGameAiStep };
    }

    function stopGameTts({ clearCache = false } = {}) {
      const gr = state.gameRoom;
      if (!gr) return;
      if (['werewolf', 'sandbox_rpg'].includes(gr.activeGame?.gameType)) {
        window.WerewolfAudio.stop(gr, { clearCache });
        return;
      }
      gr.ttsPlaybackEpoch = (gr.ttsPlaybackEpoch || 0) + 1;
      gr.ttsPlaybackCancel?.();
      gr.ttsPlaybackCancel = null;
      gr.ttsQueue = [];
      gr.ttsPlaying = false;
      gr.ttsManualPlaying = false;
      gr.ttsSpeakingSeatId = '';
      gr.ttsSpeakingKey = '';
      gr.ttsSpeakingText = '';
      gr.ttsSpeakingAuthor = '';
      gr.ttsSpeakingPersona = '';
      gr.ttsSpeakingKind = '';
      gr.ttsSpeakingSeatNumber = 0;
      if (gr.ttsAudioEl) {
        try {
          gr.ttsAudioEl.pause();
          gr.ttsAudioEl.removeAttribute('src');
          gr.ttsAudioEl.load();
        } catch {}
      }
      try {
        if (window.speechSynthesis && typeof window.speechSynthesis.cancel === 'function') {
          window.speechSynthesis.cancel();
        }
      } catch {}
      if (clearCache && gr.ttsAudioCache) {
        for (const blobUrl of gr.ttsAudioCache.values()) {
          try { URL.revokeObjectURL(blobUrl); } catch {}
        }
        gr.ttsAudioCache.clear();
      }
    }

    function ensureGameAudioEl() {
      const gr = state.gameRoom;
      if (!gr.ttsAudioEl) {
        gr.ttsAudioEl = new Audio();
        gr.ttsAudioEl.preload = 'auto';
      }
      return gr.ttsAudioEl;
    }

    function setGameExperienceMode(mode) {
      const gr = state.gameRoom;
      if (!gr) return;
      const next = mode === 'text' ? 'text' : 'voice';
      if (gr.experienceMode === next) return;
      gr.experienceMode = next;
      gr.voiceEnabled = next === 'voice';
      gr.ttsNeedsGesture = false;
      try {
        localStorage.setItem('hub_game_mode_v1', next);
        localStorage.setItem('hub_game_voice_v1', gr.voiceEnabled ? '1' : '0');
      } catch {}
      if (next === 'text') {
        stopGameTts();
      } else {
        ensureGameAudioEl();
        if (['werewolf', 'sandbox_rpg'].includes(gr.activeGame?.gameType)) window.WerewolfAudio.unlock(gr, werewolfAudioHooks());
        gr.voiceLogExpanded = false;
      }
      renderGameRoom();
      scheduleGameAutoPlay();
    }

    function seedGameTtsHistory(game, { fresh = false } = {}) {
      const gr = state.gameRoom;
      gr.ttsSpokenKeys = new Set();
      if (!game) return;
      if (['werewolf', 'sandbox_rpg'].includes(game.gameType)) {
        window.WerewolfAudio.seed(gr, game, { fresh });
        return;
      }
      for (const sp of (game.speeches || [])) {
        if (sp && sp.id) gr.ttsSpokenKeys.add(`sp:${sp.id}`);
      }
      for (const rr of (game.roundResults || [])) {
        if (rr && rr.round) gr.ttsSpokenKeys.add(`rr:${rr.round}`);
      }
      if (game.phase === 'finished') {
        gr.ttsSpokenKeys.add(`fin:${game.gameId}`);
      }
    }

    function enqueueGameTtsForDiff(game) {
      const gr = state.gameRoom;
      if (gr?.active && ['werewolf', 'sandbox_rpg'].includes(game?.gameType)) {
        window.WerewolfAudio.enqueue(gr, game, werewolfAudioHooks());
        return;
      }
      if (!gr || !gr.active || gr.experienceMode !== 'voice' || !gr.voiceEnabled || !game || !game.gameId) return;
      const seatById = new Map((game.seats || []).map((s) => [s.seatId, s]));
      let added = false;
      for (const sp of (game.speeches || [])) {
        if (!sp || !sp.id || !sp.text) continue;
        const key = `sp:${sp.id}`;
        if (gr.ttsSpokenKeys.has(key)) continue;
        gr.ttsSpokenKeys.add(key);
        const seat = seatById.get(sp.seatId) || null;
        gr.ttsQueue.push({
          key,
          gameId: game.gameId,
          seatId: sp.seatId || '',
          voice: sp.voice || '',
          text: sp.text,
          author: seat
            ? formatGameSeatPrimaryName(seat, { includeSeatNumber: true })
            : (sp.seatLabel || `${sp.seatNumber || ''}号`),
          persona: seat ? (seat.persona || '') : '',
          kind: seat ? (seat.kind || 'ai') : 'ai',
          seatNumber: sp.seatNumber || (seat ? seat.seatNumber : 0),
          manual: false,
        });
        added = true;
      }
      for (const rr of (game.roundResults || [])) {
        if (!rr || !rr.round || !rr.summary) continue;
        const key = `rr:${rr.round}`;
        if (gr.ttsSpokenKeys.has(key)) continue;
        gr.ttsSpokenKeys.add(key);
        gr.ttsQueue.push({
          key,
          gameId: game.gameId,
          seatId: '',
          voice: '',
          text: `第 ${rr.round} 轮唱票结束。${rr.summary}`,
          author: '法官主持',
          persona: '唱票播报',
          kind: 'moderator',
          seatNumber: 0,
          manual: false,
        });
        added = true;
      }
      if (game.phase === 'finished') {
        const key = `fin:${game.gameId}`;
        if (!gr.ttsSpokenKeys.has(key)) {
          gr.ttsSpokenKeys.add(key);
          const winLine = game.gameType === 'cabin_auction' ? (game.events?.findLast?.((e) => e.kind === 'winner')?.text || '山顶木屋对局结束！')
            : game.gameType === 'werewolf' ? (game.winner === 'wolf' ? '游戏结束，狼人获胜！' : '游戏结束，好人获胜！')
            : (game.winner === 'undercover' ? '游戏结束，卧底获胜！' : '游戏结束，平民获胜！');
          gr.ttsQueue.push({
            key,
            gameId: game.gameId,
            seatId: '',
            voice: '',
            text: `${winLine}${game.winReason || ''}`,
            author: '法官主持',
            persona: '终局揭晓',
            kind: 'moderator',
            seatNumber: 0,
            manual: false,
          });
          added = true;
        }
      }
      if (added && !gr.ttsPlaying) {
        drainGameTtsQueue();
      }
    }

    function speakFallbackBrowserTts(text) {
      return new Promise((resolve) => {
        try {
          if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
            resolve();
            return;
          }
          const utter = new SpeechSynthesisUtterance(String(text || ''));
          utter.lang = 'zh-CN';
          utter.rate = 1.08;
          utter.onend = () => resolve();
          utter.onerror = () => resolve();
          window.speechSynthesis.speak(utter);
        } catch {
          resolve();
        }
      });
    }

    async function playSingleGameTtsItem(item) {
      const gr = state.gameRoom;
      if (!item || !item.text || !gr.active || (!gr.voiceEnabled && !item.manual)) return;
      const epoch = gr.ttsPlaybackEpoch || 0;
      const valid = () => (gr.ttsPlaybackEpoch || 0) === epoch
        && gr.active && (gr.voiceEnabled || item.manual);
      let blobUrl = gr.ttsAudioCache.get(item.key) || '';
      if (!blobUrl && gr.ttsEnabledServer !== false) {
        try {
          const res = await fetch(`/api/games/${encodeURIComponent(item.gameId)}/tts`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: item.text,
              seatId: item.seatId || '',
              voice: item.voice || '',
            }),
          });
          if (res.status === 503) {
            gr.ttsEnabledServer = false;
          } else if (res.ok) {
            const blob = await res.blob();
            if (!valid()) return;
            blobUrl = URL.createObjectURL(blob);
            gr.ttsAudioCache.set(item.key, blobUrl);
          }
        } catch {}
      }

      if (!valid()) return;

      if (!blobUrl) {
        await speakFallbackBrowserTts(item.text);
        return;
      }

      const audio = ensureGameAudioEl();
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          gr.ttsPlaybackCancel = null;
          audio.onended = null;
          audio.onerror = null;
          resolve();
        };
        gr.ttsPlaybackCancel = done;
        audio.onended = done;
        audio.onerror = done;
        audio.src = blobUrl;
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.then(() => {
            if (valid()) gr.ttsNeedsGesture = false;
          }).catch(() => {
            if (valid()) gr.ttsNeedsGesture = true;
            done();
          });
        }
      });
    }

    async function drainGameTtsQueue() {
      const gr = state.gameRoom;
      if (!gr || gr.ttsPlaying) return;
      if (!gr.active || gr.ttsQueue.length === 0) return;
      if (!gr.voiceEnabled && !gr.ttsQueue[0].manual) return;
      const epoch = gr.ttsPlaybackEpoch || 0;
      gr.ttsPlaying = true;
      try {
        while (gr.active && (gr.ttsPlaybackEpoch || 0) === epoch && gr.ttsQueue.length > 0) {
          const nextItem = gr.ttsQueue[0];
          if (!gr.voiceEnabled && !nextItem.manual) break;
          const item = gr.ttsQueue.shift();
          gr.ttsManualPlaying = Boolean(item.manual);
          gr.ttsSpeakingSeatId = item.seatId || '';
          gr.ttsSpeakingKey = item.key || '';
          gr.ttsSpeakingText = item.text || '';
          gr.ttsSpeakingAuthor = item.author || '';
          gr.ttsSpeakingPersona = item.persona || '';
          gr.ttsSpeakingKind = item.kind || '';
          gr.ttsSpeakingSeatNumber = item.seatNumber || 0;
          renderGameRoom();
          await playSingleGameTtsItem(item);
        }
      } finally {
        if ((gr.ttsPlaybackEpoch || 0) === epoch) {
          gr.ttsPlaying = false;
          gr.ttsManualPlaying = false;
          gr.ttsSpeakingSeatId = '';
          gr.ttsSpeakingKey = '';
          gr.ttsSpeakingText = '';
          gr.ttsSpeakingAuthor = '';
          gr.ttsSpeakingPersona = '';
          gr.ttsSpeakingKind = '';
          gr.ttsSpeakingSeatNumber = 0;
          if (gr.active) {
            renderGameRoom();
            scheduleGameAutoPlay();
          }
        }
      }
    }

    function replayGameSpeechTts(gameId, sp) {
      const gr = state.gameRoom;
      if (!gr || !sp || !sp.text) return;
      if (['werewolf', 'sandbox_rpg'].includes(gr.activeGame?.gameType)) {
        window.WerewolfAudio.replay(gr, gameId, sp, werewolfAudioHooks());
        return;
      }
      gr.ttsNeedsGesture = false;
      stopGameTts();
      const seats = (gr.activeGame && Array.isArray(gr.activeGame.seats)) ? gr.activeGame.seats : [];
      const seat = seats.find((s) => s.seatId === sp.seatId) || null;
      gr.ttsQueue.push({
        key: `sp:${sp.id}`,
        gameId,
        seatId: sp.seatId || '',
        voice: sp.voice || '',
        text: sp.text,
        author: seat
          ? formatGameSeatPrimaryName(seat, { includeSeatNumber: true })
          : (sp.seatLabel || `${sp.seatNumber || ''}号`),
        persona: seat ? (seat.persona || '') : '',
        kind: seat ? (seat.kind || 'ai') : 'ai',
        seatNumber: sp.seatNumber || (seat ? seat.seatNumber : 0),
        manual: true,
      });
      drainGameTtsQueue();
    }

    function enterGameRoomChrome(titleText, subtitleText = 'Agent 游戏房 · 谁是卧底') {
      if (els.chatTitle && titleText) els.chatTitle.textContent = titleText;
      if (els.hostStatusDot) els.hostStatusDot.className = 'status-dot online';
      if (els.hostStatusText) els.hostStatusText.textContent = subtitleText;
      if (els.hostUpdateBanner) els.hostUpdateBanner.classList.add('hidden');
      if (els.roomSubviewTabs) els.roomSubviewTabs.classList.add('hidden');
      if (els.roomWorkordersView) els.roomWorkordersView.classList.add('hidden');
      if (els.roomBatchBanner) els.roomBatchBanner.classList.add('hidden');
      if (els.roomContextBanner) els.roomContextBanner.classList.add('hidden');
      if (els.smLedgerBtn) els.smLedgerBtn.classList.add('hidden');
      if (els.smPolicyBtn) els.smPolicyBtn.classList.add('hidden');
      if (els.roomRenameBtn) els.roomRenameBtn.classList.add('hidden');
      if (els.roomMembersBtn) els.roomMembersBtn.classList.add('hidden');
      if (els.modelSelect) els.modelSelect.classList.add('hidden');
      if (els.readonlyWatchBanner) els.readonlyWatchBanner.classList.add('hidden');
      if (els.messagesStage) els.messagesStage.classList.add('hidden');
      if (els.composerWrap) els.composerWrap.classList.add('hidden');
      if (els.composer) els.composer.classList.add('hidden');
      if (els.gameRoomView) els.gameRoomView.classList.remove('hidden');
    }

    function exitGameRoomView() {
      if (!state.gameRoom || !state.gameRoom.active) return;
      window.WerewolfStage.cleanup(state.gameRoom, { reset: true });
      pauseGameAutoPlay();
      stopGameTts({ clearCache: true });
      state.gameRoom.active = false;
      if (els.gameRoomView) els.gameRoomView.classList.add('hidden');
      if (els.messagesStage) els.messagesStage.classList.remove('hidden');
      if (els.composerWrap) els.composerWrap.classList.remove('hidden');
      if (els.composer) els.composer.classList.remove('hidden');
    }

    function extractGameAgentModels(agent) {
      if (!agent) return [];
      let rawList = Array.isArray(agent.availableModels) && agent.availableModels.length > 0
        ? agent.availableModels
        : (Array.isArray(agent.models) && agent.models.length > 0 ? agent.models : []);
      let def = String(agent.defaultModel || '').trim();
      if (rawList.length === 0 && agent.hostId && Array.isArray(state.hosts)) {
        const matchedHost = state.hosts.find((h) => h && (h.hostId === agent.hostId || h.agentId === agent.hostId));
        if (matchedHost) {
          if (Array.isArray(matchedHost.models) && matchedHost.models.length > 0) {
            rawList = matchedHost.models;
          } else if (Array.isArray(matchedHost.availableModels) && matchedHost.availableModels.length > 0) {
            rawList = matchedHost.availableModels;
          }
          if (!def && matchedHost.defaultModel) {
            def = String(matchedHost.defaultModel || '').trim();
          }
        }
      }
      const seen = new Set();
      const out = [];
      for (const item of rawList) {
        const id = String(item && typeof item === 'object' ? (item.id || item.name || '') : (item || '')).trim();
        if (id && !seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      if (def && !seen.has(def)) {
        out.unshift(def);
      }
      return out;
    }

    function formatGameAdapterLabel(seat) {
      if (!seat) return 'AI';
      if (seat.kind === 'human') return '人类玩家';
      const at = String(seat.adapterType || '').trim().toLowerCase();
      const hid = String(seat.hostId || '').trim().toLowerCase();
      const model = String(seat.model || '').trim().toLowerCase();
      if (hid === 'rule-bot' || at === 'rule-bot' || model === 'rule-bot') return '规则机器人';
      if (at.includes('dsh')) return 'DSH';
      if (at.includes('copilot')) return 'Copilot';
      return at ? at.toUpperCase() : 'AI';
    }

    function formatGameSeatModel(seat) {
      if (!seat || seat.kind === 'human') return '';
      const agentLabel = formatGameAdapterLabel(seat);
      if (agentLabel === '规则机器人') return '';
      return String(seat.model || '').trim();
    }

    function formatGameSeatPrimaryName(seat, { includeSeatNumber = false } = {}) {
      if (!seat) return '';
      const agentLabel = formatGameAdapterLabel(seat);
      const model = formatGameSeatModel(seat);
      const base = model ? `${agentLabel} · ${model}` : agentLabel;
      return includeSeatNumber && seat.seatNumber ? `#${seat.seatNumber} ${base}` : base;
    }

    function formatGameSeatTooltip(seat) {
      if (!seat) return '';
      if (seat.kind === 'human') {
        return seat.hostDisplayName ? `玩家：${seat.hostDisplayName}` : '人类玩家';
      }
      if (formatGameAdapterLabel(seat) === '规则机器人') return '内置规则机器人';
      return seat.hostDisplayName ? `宿主机：${seat.hostDisplayName}` : '';
    }

    function formatGameTopTitle(game) {
      if (!game) return '谁是卧底';
      const name = game.gameType === 'cabin_auction' ? '山顶木屋拍卖' : game.gameType === 'sandbox_rpg' ? '角色扮演沙盒' : game.gameType === 'werewolf' ? '九人狼人杀' : '谁是卧底';
      const raw = String(game.title || '').trim();
      if (raw) {
        if (game.gameType === 'werewolf' && raw.startsWith('狼人杀')) return `九人${raw}`;
        return raw.startsWith(name) ? raw : `${name} · ${raw}`;
      }
      return `${name} · 第 ${Math.max(1, Number(game.gameNumber) || 1)} 局`;
    }

    function randomizeGameSeats() {
      const gr = state.gameRoom;
      const aiCount = gr.setupPlayMode === 'play' ? Math.max(1, gr.setupSeatCount - 1) : gr.setupSeatCount;
      const pool = (gr.agents || []).filter((a) => a && a.online);
      const personas = gr.personas || [];
      const shuffledPersonas = personas.slice().sort(() => Math.random() - 0.5);
      const shuffledHosts = pool.slice().sort(() => Math.random() - 0.5);
      const usedCombos = new Set();
      const nextSeats = [];

      for (let i = 0; i < aiCount; i += 1) {
        const persona = shuffledPersonas.length > 0 ? shuffledPersonas[i % shuffledPersonas.length].name : '';
        if (shuffledHosts.length === 0) {
          nextSeats.push({ hostId: '', model: '', persona });
          continue;
        }
        const agent = shuffledHosts[i % shuffledHosts.length];
        const models = extractGameAgentModels(agent);
        let pickedModel = agent.defaultModel || '';
        if (models.length > 0) {
          const fresh = models.filter((m) => !usedCombos.has(`${agent.hostId}:${m}`));
          const candidates = fresh.length > 0 ? fresh : models;
          pickedModel = candidates[Math.floor(Math.random() * candidates.length)];
          usedCombos.add(`${agent.hostId}:${pickedModel}`);
        }
        nextSeats.push({
          hostId: agent.hostId,
          model: pickedModel,
          persona,
        });
      }
      gr.setupCustomSeats = nextSeats;
    }

    function syncGameCustomSeats({ forceRemix = false } = {}) {
      const gr = state.gameRoom;
      gr.setupSeatCount = Math.max(3, Math.min(8, Number(gr.setupSeatCount) || 4));
      if (gr.setupSeatCount < 6) {
        gr.setupUndercoverCount = 1;
      } else if (gr.setupUndercoverCount !== 1 && gr.setupUndercoverCount !== 2) {
        gr.setupUndercoverCount = 2;
      }
      if (forceRemix) {
        randomizeGameSeats();
        return;
      }
      const aiCount = gr.setupPlayMode === 'play' ? Math.max(1, gr.setupSeatCount - 1) : gr.setupSeatCount;
      const pool = (gr.agents || []).filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
      const onlineIds = new Set(pool.map((a) => a.hostId));
      const personas = gr.personas || [];
      const usedCombos = new Set(
        gr.setupCustomSeats
          .filter((s) => s && s.hostId && onlineIds.has(s.hostId) && s.model && s.model !== 'rule-bot')
          .map((s) => `${s.hostId}:${s.model}`),
      );
      while (gr.setupCustomSeats.length < aiCount) {
        const idx = gr.setupCustomSeats.length;
        const pick = pool.length > 0 ? pool[idx % pool.length] : null;
        const models = pick ? extractGameAgentModels(pick) : [];
        let pickedModel = '';
        if (pick) {
          const fresh = models.filter((m) => !usedCombos.has(`${pick.hostId}:${m}`));
          pickedModel = fresh[0] || models[idx % Math.max(1, models.length)] || pick.defaultModel || '';
          if (pickedModel) usedCombos.add(`${pick.hostId}:${pickedModel}`);
        }
        gr.setupCustomSeats.push({
          hostId: pick ? pick.hostId : '',
          model: pick ? pickedModel : '',
          persona: personas.length > 0 ? personas[idx % personas.length].name : '',
        });
      }
      if (gr.setupCustomSeats.length > aiCount) {
        gr.setupCustomSeats.length = aiCount;
      }
      // Always upgrade any stale rule-bot or offline placeholder seats to real online Agents + real models
      if (pool.length > 0) {
        for (let i = 0; i < gr.setupCustomSeats.length; i += 1) {
          const seat = gr.setupCustomSeats[i];
          if (!seat) continue;
          if (!seat.hostId || seat.hostId === 'rule-bot' || !onlineIds.has(seat.hostId)) {
            const pick = pool[i % pool.length];
            const models = extractGameAgentModels(pick);
            const fresh = models.filter((m) => !usedCombos.has(`${pick.hostId}:${m}`));
            const picked = fresh[0] || models[i % Math.max(1, models.length)] || pick.defaultModel || '';
            seat.hostId = pick.hostId;
            seat.model = picked;
            if (picked) usedCombos.add(`${pick.hostId}:${picked}`);
            continue;
          }
          if (!seat.model || seat.model === 'rule-bot') {
            const matched = pool.find((a) => a.hostId === seat.hostId);
            if (!matched) continue;
            const models = extractGameAgentModels(matched);
            if (models.length > 0) {
              const fresh = models.filter((m) => !usedCombos.has(`${matched.hostId}:${m}`));
              const picked = fresh[0] || models[i % models.length];
              seat.model = picked;
              usedCombos.add(`${matched.hostId}:${picked}`);
            } else if (matched.defaultModel) {
              seat.model = matched.defaultModel;
            }
          }
        }
      }
    }

    async function openGameRoomLobby() {
      clearPendingReplyTo();
      pauseGameAutoPlay();
      stopGameTts({ clearCache: true });
      state.gameRoom.active = true;
      state.gameRoom.view = 'lobby';
      state.gameRoom.error = '';
      syncGameQuery('lobby');
      enterGameRoomChrome('Agent 游戏房', 'Agent 游戏房 · 大厅');
      renderSessions();
      renderGameRoom();
      await loadGameRoomList();
    }

    async function loadGameRoomList({ silent = false } = {}) {
      if (!silent) {
        state.gameRoom.loading = true;
        renderGameRoom();
      }
      try {
        const data = await api('/api/games');
        state.gameRoom.games = Array.isArray(data.games) ? data.games : [];
        state.gameRoom.agents = Array.isArray(data.agents) ? data.agents : [];
        state.gameRoom.personas = Array.isArray(data.personas) ? data.personas : [];
        state.gameRoom.sandboxTemplates = Array.isArray(data.sandboxTemplates) ? data.sandboxTemplates : [];
        if (Array.isArray(data.catalog) && data.catalog.length > 0) {
          state.gameRoom.catalog = data.catalog;
        }
        for (const fallback of [
          { gameType: 'werewolf', name: '九人狼人杀', available: true },
          { gameType: 'sandbox_rpg', name: '角色扮演沙盒', available: true },
          { gameType: 'cabin_auction', name: '山顶木屋拍卖', available: true },
        ]) {
          if (!state.gameRoom.catalog.some((item) => item.gameType === fallback.gameType)) state.gameRoom.catalog.push(fallback);
        }
        state.gameRoom.gamesLoaded = true;
        syncGameCustomSeats();
        if (!silent) state.gameRoom.error = '';
      } catch (err) {
        if (!silent) state.gameRoom.error = (err && err.message) || '加载游戏房列表失败';
      } finally {
        if (!silent) state.gameRoom.loading = false;
        renderSessions();
        if (state.gameRoom.active) renderGameRoom();
      }
    }

    async function deleteGameMatch(gameId) {
      const id = String(gameId || '').trim();
      if (!id) return false;
      const wasActive = Boolean(
        state.gameRoom.active
        && state.gameRoom.view === 'match'
        && state.gameRoom.activeGame
        && state.gameRoom.activeGame.gameId === id,
      );
      if (wasActive) { pauseGameAutoPlay(); stopGameTts({ clearCache: true }); }
      try {
        await api(`/api/games/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } catch (err) {
        state.gameRoom.error = (err && err.message) || '删除对局失败';
        if (state.gameRoom.active) renderGameRoom();
        return false;
      }
      state.gameRoom.games = (state.gameRoom.games || []).filter((g) => g && g.gameId !== id);
      if (state.gameRoom.activeGame && state.gameRoom.activeGame.gameId === id) {
        state.gameRoom.activeGame = null;
      }
      if (wasActive) {
        await openGameRoomLobby();
      } else {
        await loadGameRoomList({ silent: !state.gameRoom.active });
      }
      return true;
    }

    async function clearFinishedGameMatches(gameType = 'undercover') {
      const gType = String(gameType || '').trim().toLowerCase();
      const qs = new URLSearchParams({ scope: 'finished' });
      if (gType) qs.set('gameType', gType);
      try {
        const res = await api(`/api/games?${qs.toString()}`, { method: 'DELETE' });
        const deletedSet = new Set(Array.isArray(res && res.deletedIds) ? res.deletedIds : []);
        if (state.gameRoom.activeGame && deletedSet.has(state.gameRoom.activeGame.gameId)) {
          state.gameRoom.activeGame = null;
          if (state.gameRoom.active && state.gameRoom.view === 'match') {
            await openGameRoomLobby();
            return true;
          }
        }
        await loadGameRoomList();
        return true;
      } catch (err) {
        state.gameRoom.error = (err && err.message) || '清空已结束对局失败';
        if (state.gameRoom.active) renderGameRoom();
        return false;
      }
    }

    async function openGameMatch(gameId, { viewMode = '' } = {}) {
      clearGameAutoPlayTimer();
      stopGameTts({ clearCache: true });
      state.gameRoom.active = true;
      state.gameRoom.view = 'match';
      state.gameRoom.autoPlay = true;
      state.gameRoom.wordVisible = false;
      state.gameRoom.voiceLogExpanded = false;
      state.gameRoom.selectedVoteTargetId = '';
      state.gameRoom.error = '';
      if (viewMode === 'blind' || viewMode === 'god') {
        state.gameRoom.spectatorViewMode = viewMode;
      } else {
        state.gameRoom.spectatorViewMode = 'blind';
      }
      if (gameId) syncGameQuery(gameId);
      enterGameRoomChrome('Agent 游戏房', 'Agent 游戏房 · 谁是卧底');
      renderSessions();
      renderGameRoom();
      if (gameId) {
        await fetchGameById(gameId);
      }
    }

    async function fetchGameById(gameId) {
      const gr = state.gameRoom;
      const epoch = gr.wwAudioEpoch || 0;
      const mode = gr.spectatorViewMode || 'blind';
      const controller = new AbortController();
      gr.wwViewAbort?.abort();
      gr.wwViewAbort = controller;
      const valid = () => gr.active && gr.view === 'match'
        && (gr.wwAudioEpoch || 0) === epoch && (gr.spectatorViewMode || 'blind') === mode
        && gr.wwViewAbort === controller;
      state.gameRoom.loading = true;
      renderGameRoom();
      try {
        const viewQ = encodeURIComponent(state.gameRoom.spectatorViewMode || 'blind');
        const data = await api(`/api/games/${encodeURIComponent(gameId)}?view=${viewQ}`, { signal: controller.signal });
        if (!valid()) return;
        if (typeof data.ttsEnabled === 'boolean') {
          state.gameRoom.ttsEnabledServer = data.ttsEnabled;
        }
        state.gameRoom.activeGame = data.game || null;
        if (data.game) state.gameRoom.activeGameType = data.game.gameType || 'undercover';
        seedGameTtsHistory(state.gameRoom.activeGame);
        if (state.gameRoom.activeGame) {
          if (state.gameRoom.activeGame.gameId) {
            syncGameQuery(state.gameRoom.activeGame.gameId);
          }
          if (els.chatTitle) {
            els.chatTitle.textContent = formatGameTopTitle(state.gameRoom.activeGame);
          }
          if (state.gameRoom.activeGame.gameType === 'werewolf' && els.hostStatusText) {
            els.hostStatusText.textContent = 'Agent 游戏房 · 九人狼人杀 · 9人局';
          }
          if (state.gameRoom.activeGame.gameType === 'sandbox_rpg' && els.hostStatusText) {
            els.hostStatusText.textContent = 'Agent 游戏房 · 角色扮演沙盒 · 导演视角';
          }
          if (state.gameRoom.activeGame.phase === 'finished' || state.gameRoom.activeGame.paused) {
            state.gameRoom.autoPlay = false;
          }
        }
        state.gameRoom.error = '';
      } catch (err) {
        if (!valid()) return;
        state.gameRoom.error = (err && err.message) || '加载对局失败';
        state.gameRoom.autoPlay = false;
      } finally {
        if (gr.wwViewAbort === controller) {
          gr.wwViewAbort = null;
          state.gameRoom.loading = false;
        }
        renderSessions();
        renderGameRoom();
        scheduleGameAutoPlay();
      }
    }

    async function createAndOpenGame({ rematchFromGameId = '' } = {}) {
      const gr = state.gameRoom;
      const isWerewolf = !rematchFromGameId && gr.activeGameType === 'werewolf';
      const isSandbox = !rematchFromGameId && gr.activeGameType === 'sandbox_rpg';
      const isCabin = !rematchFromGameId && gr.activeGameType === 'cabin_auction';
      const onlineAgents = (gr.agents || []).filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
      if (!rematchFromGameId && onlineAgents.length === 0) {
        gr.error = '暂无在线 Agent，无法开全 Agent 局，请先连接至少 1 台宿主机。';
        renderGameRoom();
        return;
      }
      const useCustomWords = !isWerewolf && !isSandbox && !isCabin && !rematchFromGameId
        && gr.setupPlayMode === 'spectate'
        && gr.setupWordMode === 'custom';
      let customCivWord = '';
      let customSpyWord = '';
      if (useCustomWords) {
        customCivWord = String(gr.setupCivilianWord || '').trim();
        customSpyWord = String(gr.setupUndercoverWord || '').trim();
        const normCiv = customCivWord.replace(/\s+/g, '').toLowerCase();
        const normSpy = customSpyWord.replace(/\s+/g, '').toLowerCase();
        if (
          !customCivWord
          || !customSpyWord
          || customCivWord.length > 24
          || customSpyWord.length > 24
          || normCiv === normSpy
        ) {
          gr.error = '请输入 1~24 字的平民词与卧底词，且两个词不能相同。';
          renderGameRoom();
          return;
        }
      }
      clearGameAutoPlayTimer();
      gr.loading = true;
      gr.error = '';
      renderGameRoom();
      try {
        if (!isWerewolf && !isSandbox && !isCabin) syncGameCustomSeats();
        const body = rematchFromGameId ? { rematchFromGameId }
          : isCabin ? window.CabinAuction.creationBody(gr)
          : isSandbox ? window.SandboxRpg.creationBody(gr)
          : isWerewolf ? window.WerewolfGame.creationBody(gr) : {
            gameType: 'undercover',
            playMode: gr.setupPlayMode,
            seatCount: gr.setupSeatCount,
            undercoverCount: gr.setupSeatCount >= 6 ? gr.setupUndercoverCount : 1,
            lineupMode: 'custom',
            customSeats: gr.setupCustomSeats,
            ...(useCustomWords
              ? {
                wordMode: 'custom',
                customWordPair: {
                  civilianWord: customCivWord,
                  undercoverWord: customSpyWord,
                },
              }
              : { wordMode: 'random' }),
          };
        const data = await api('/api/games', {
          method: 'POST',
          body: JSON.stringify(body),
        });
        if (data && data.game) {
          stopGameTts({ clearCache: true });
          gr.activeGame = data.game;
          gr.activeGameType = data.game.gameType || 'undercover';
          seedGameTtsHistory(data.game, { fresh: true });
          gr.view = 'match';
          if (['werewolf', 'sandbox_rpg'].includes(data.game.gameType)) enqueueGameTtsForDiff(data.game);
          gr.wordVisible = false;
          gr.voiceLogExpanded = false;
          gr.selectedVoteTargetId = '';
          gr.spectatorViewMode = 'blind';
          if (data.game.gameId) syncGameQuery(data.game.gameId);
          enterGameRoomChrome(
            formatGameTopTitle(data.game),
            `Agent 游戏房 · ${data.game.seatCount || gr.setupSeatCount}人局`,
          );
          gr.autoPlay = data.game.phase !== 'finished' && !data.game.paused;
          loadGameRoomList({ silent: true }).catch(() => {});
        }
      } catch (err) {
        gr.error = (err && err.message) || '创建对局失败';
      } finally {
        gr.loading = false;
        renderSessions();
        renderGameRoom();
        scheduleGameAutoPlay();
      }
    }

    async function submitGameAction(payload) {
      const g = state.gameRoom.activeGame;
      if (!g || !g.gameId || state.gameRoom.stepping) return;
      if (payload && payload.type === 'take_over_seat') {
        pauseGameAutoPlay();
        stopGameTts({ clearCache: false });
        state.gameRoom.wordVisible = false;
      }
      const gr = state.gameRoom;
      const epoch = gr.wwAudioEpoch || 0;
      const valid = () => g.gameType !== 'werewolf' || (gr.active && gr.view === 'match'
        && gr.activeGame?.gameId === g.gameId && (gr.wwAudioEpoch || 0) === epoch);
      const flight = g.gameType === 'werewolf' ? {} : null;
      const controller = flight && typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (flight) {
        gr.wwActionFlight = flight;
        gr.wwActionAbort = controller;
      }
      state.gameRoom.stepping = true;
      state.gameRoom.error = '';
      state.gameRoom.failedTurn = null;
      renderGameRoom();
      try {
        const data = await api(`/api/games/${encodeURIComponent(g.gameId)}/action`, {
          method: 'POST',
          ...(controller ? { signal: controller.signal } : {}),
          body: JSON.stringify({
            ...payload,
            viewMode: state.gameRoom.spectatorViewMode || 'blind',
          }),
        });
        if (!valid()) return;
        if (data && data.game) {
          if (g.gameType === 'werewolf') window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
          else state.gameRoom.activeGame = data.game;
          if (payload.type === 'vote') state.gameRoom.selectedVoteTargetId = '';
          if (payload.type === 'take_over_seat') {
            state.gameRoom.autoPlay = false;
            state.gameRoom.wordVisible = false;
          } else if (payload.type === 'switch_to_spectate' && data.game.phase !== 'finished') {
            state.gameRoom.autoPlay = true;
          }
          if (g.gameType !== 'werewolf') enqueueGameTtsForDiff(data.game);
        }
      } catch (err) {
        if (!valid()) return;
        state.gameRoom.error = (err && err.message) || '提交操作失败';
      } finally {
        if (flight && gr.wwActionFlight === flight) {
          gr.wwActionFlight = null;
          gr.wwActionAbort = null;
        }
        state.gameRoom.stepping = false;
        renderGameRoom();
        scheduleGameAutoPlay();
      }
    }

    function acceptSandboxGame(game, gameId) {
      const gr = state.gameRoom;
      if (!gr.active || gr.view !== 'match' || gr.activeGame?.gameId !== gameId
        || game?.gameId !== gameId || game.gameType !== 'sandbox_rpg'
        || !Number.isFinite(game.revision) || game.revision < gr.activeGame.revision) return false;
      gr.activeGame = game;
      enqueueGameTtsForDiff(game);
      return true;
    }

    async function submitSandboxAction(payload) {
      const gr = state.gameRoom;
      const game = gr.activeGame;
      if (!gr.active || gr.view !== 'match' || game?.gameType !== 'sandbox_rpg') return false;
      clearGameAutoPlayTimer();
      gr.sandboxActions = (gr.sandboxActions || 0) + 1;
      gr.error = '';
      gr.failedTurn = null;
      try {
        const data = await api(`/api/games/${encodeURIComponent(game.gameId)}/action`, {
          method: 'POST', body: JSON.stringify(payload),
        });
        return acceptSandboxGame(data?.game, game.gameId);
      } catch (err) {
        if (gr.active && gr.view === 'match' && gr.activeGame?.gameId === game.gameId) {
          if (err?.data?.game) acceptSandboxGame(err.data.game, game.gameId);
          gr.error = err?.message || '导演操作失败，已暂停推进';
          pauseGameAutoPlay();
        }
        return false;
      } finally {
        gr.sandboxActions = Math.max(0, (gr.sandboxActions || 1) - 1);
        renderGameRoom();
        scheduleGameAutoPlay();
      }
    }

    async function triggerGameAiStep({ lookahead = false } = {}) {
      const gr = state.gameRoom;
      const g = gr.wwRevealBatches?.at(-1)?.game || gr.activeGame;
      if (!gr.active || gr.view !== 'match' || !g || !g.gameId || gr.stepping
        || gr.wwStepFlight || (gr.wwRevealBatches?.length || 0) >= 2
        || (!lookahead && gr.wwRevealGame)) return;
      if (g.phase === 'finished' && !gr.wwNeedsSync) {
        pauseGameAutoPlay();
        return;
      }
      if (g.gameType === 'werewolf' && !gr.wwNeedsSync && (g.isHumanTurn || g.paused)) return;
      if (lookahead && (!gr.autoPlay || !gr.wwAudioStarted || gr.wwAudioPaused)) return;
      const epoch = gr.wwAudioEpoch || 0;
      const mode = gr.spectatorViewMode || 'blind';
      const valid = () => gr.active && gr.view === 'match' && gr.activeGame?.gameId === g.gameId
        && (gr.wwAudioEpoch || 0) === epoch && (gr.spectatorViewMode || 'blind') === mode;
      const flight = {};
      const controller = g.gameType === 'werewolf' ? new AbortController() : null;
      gr.wwStepFlight = flight;
      gr.wwStepAbort = controller;
      gr.stepping = true;
      gr.error = '';
      gr.failedTurn = null;
      renderGameRoom();
      try {
        const syncing = g.gameType === 'werewolf' && gr.wwNeedsSync;
        const data = await api(`/api/games/${encodeURIComponent(g.gameId)}${syncing
          ? `?view=${encodeURIComponent(mode)}` : '/step'}`, {
          ...(syncing ? {} : {
            method: 'POST',
            body: JSON.stringify({
              viewMode: mode,
              ...(g.gameType === 'sandbox_rpg' ? { continuous: Boolean(gr.autoPlay) } : {}),
            }),
          }),
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (g.gameType === 'sandbox_rpg') {
          acceptSandboxGame(data?.game, g.gameId);
          return;
        }
        if (!valid()) return;
        if (syncing) gr.wwNeedsSync = false;
        if (data && data.game) {
          if (g.gameType === 'werewolf') window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
          else { gr.activeGame = data.game; enqueueGameTtsForDiff(data.game); }
        }
        if (data && data.waitingForHuman) {
          if (g.gameType === 'werewolf') clearGameAutoPlayTimer();
          else pauseGameAutoPlay();
        }
      } catch (err) {
        const errData = (err && err.data && typeof err.data === 'object') ? err.data : null;
        if (g.gameType === 'sandbox_rpg') {
          if (!gr.active || gr.view !== 'match' || gr.activeGame?.gameId !== g.gameId) return;
          if (errData?.game && errData.game.revision < gr.activeGame.revision) return;
          if (!errData?.game && gr.activeGame.revision > g.revision) return;
          if (errData?.game) acceptSandboxGame(errData.game, g.gameId);
          gr.error = err?.message || '演员回合失败，已暂停推进';
          pauseGameAutoPlay();
          return;
        }
        if (!valid()) return;
        if (errData && errData.game) {
          if (g.gameType === 'werewolf') window.WerewolfAudio.accept(gr, errData.game, werewolfAudioHooks());
          else gr.activeGame = errData.game;
        }
        if (err && err.code === 'AGENT_TURN_FAILED') {
          gr.failedTurn = {
            seatId: (errData && errData.seatId) || '',
            seatLabel: (errData && errData.seatLabel) || '',
            error: (err && err.message) || 'Agent 响应失败，已暂停对局',
          };
        }
        gr.error = (err && err.message) || '推进 AI 回合失败';
        pauseGameAutoPlay();
      } finally {
        if (gr.wwStepFlight === flight) {
          gr.wwStepFlight = null;
          gr.wwStepAbort = null;
          gr.stepping = false;
        }
        renderGameRoom();
        scheduleGameAutoPlay();
      }
    }

    function scheduleGameAutoPlay() {
      const gr = state.gameRoom;
      clearGameAutoPlayTimer();
      if (!gr.active || gr.view !== 'match' || gr.stepping || gr.sandboxActions || !gr.activeGame) return;
      if (gr.activeGame.gameType === 'werewolf' && gr.wwNeedsSync
        && gr.autoPlay && (!gr.voiceEnabled || gr.experienceMode !== 'voice' || !gr.wwAudioPaused)) {
        gr.autoPlayTimer = setTimeout(() => {
          gr.autoPlayTimer = null;
          triggerGameAiStep();
        }, 0);
        return;
      }
      if (gr.failedTurn || gr.activeGame.paused) return;
      if (document.visibilityState === 'hidden') {
        return;
      }
      // Wait until current voice line finishes so speakers never talk over each other
      if (gr.voiceEnabled && (gr.ttsPlaying || (gr.ttsQueue && gr.ttsQueue.length > 0))) {
        if (gr.activeGame.gameType === 'werewolf') window.WerewolfAudio.lookahead(gr, werewolfAudioHooks());
        return;
      }
      const g = gr.activeGame;
      if (g.phase === 'finished') {
        pauseGameAutoPlay();
        return;
      }
      if (g.gameType === 'werewolf' && (!gr.autoPlay || g.isHumanTurn)) return;
      const shouldAutoAdvancePlay = g.playMode === 'play'
        && g.phase !== 'reveal_vote'
        && !g.isHumanTurn;
      const shouldAutoAdvanceSpectate = g.playMode === 'spectate' && gr.autoPlay;
      if (!shouldAutoAdvancePlay && !shouldAutoAdvanceSpectate) return;

      const delay = gr.voiceEnabled
        ? 450
        : (g.playMode === 'play' ? 700 : Math.max(800, Number(gr.speedMs || 1800)));
      gr.autoPlayTimer = setTimeout(() => {
        gr.autoPlayTimer = null;
        triggerGameAiStep();
      }, delay);
    }

    function bindEvents() {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && state.gameRoom && state.gameRoom.active && state.gameRoom.view === 'match') {
          scheduleGameAutoPlay();
        }
      });
    }

    function renderGameRoom() {
      const sandboxFocus = window.SandboxRpg.captureFocus();
      if (state.gameRoom) window.WerewolfStage.cleanup(state.gameRoom, {
        reset: state.gameRoom.view !== 'match' || !['werewolf', 'sandbox_rpg'].includes(state.gameRoom.activeGame?.gameType),
      });
      if (!els.gameRoomView || !state.gameRoom || !state.gameRoom.active) return;
      els.gameRoomView.textContent = '';
      const shell = document.createElement('div');
      shell.className = 'game-shell';
      if (state.gameRoom.error) {
        const errBox = document.createElement('div');
        errBox.className = 'game-error-box';
        const errText = document.createElement('span');
        errText.className = 'game-error-text';
        errText.textContent = state.gameRoom.error;
        errBox.appendChild(errText);
        if (state.gameRoom.view === 'match' && state.gameRoom.activeGame && state.gameRoom.failedTurn) {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'btn-secondary game-error-retry-btn';
          retryBtn.textContent = state.gameRoom.stepping ? '重试中…' : '🔄 重试当前回合';
          retryBtn.disabled = state.gameRoom.stepping;
          retryBtn.addEventListener('click', () => {
            state.gameRoom.failedTurn = null;
            state.gameRoom.error = '';
            triggerGameAiStep();
          });
          errBox.appendChild(retryBtn);
        }
        shell.appendChild(errBox);
      }
      if (state.gameRoom.view === 'match' && state.gameRoom.activeGame) {
        const gt = state.gameRoom.activeGame.gameType;
        if (gt === 'cabin_auction') window.CabinAuction.renderMatch(shell, state.gameRoom.activeGame, werewolfGameContext());
        else if (gt === 'sandbox_rpg') window.SandboxRpg.renderMatch(shell, state.gameRoom.activeGame, werewolfGameContext());
        else if (gt === 'werewolf') window.WerewolfGame.renderMatch(shell, state.gameRoom.activeGame, werewolfGameContext());
        else renderGameMatchInto(shell, state.gameRoom.activeGame);
      } else {
        window.SandboxRpg.renderSwitcher(shell, werewolfGameContext());
        const gt = state.gameRoom.activeGameType;
        if (gt === 'cabin_auction') window.CabinAuction.renderLobby(shell, werewolfGameContext());
        else if (gt === 'sandbox_rpg') window.SandboxRpg.renderLobby(shell, werewolfGameContext());
        else if (gt === 'werewolf') window.WerewolfGame.renderLobby(shell, werewolfGameContext());
        else renderGameLobbyInto(shell);
      }
      els.gameRoomView.appendChild(shell);
      window.SandboxRpg.restoreFocus(shell, sandboxFocus);
    }

    function werewolfGameContext() {
      return {
        gr: state.gameRoom,
        render: renderGameRoom,
        models: extractGameAgentModels,
        adapterLabel: formatGameAdapterLabel,
        seatName: formatGameSeatPrimaryName,
        title: formatGameTopTitle,
        refresh: loadGameRoomList,
        create: createAndOpenGame,
        open: openGameMatch,
        remove: deleteGameMatch,
        clearFinished: clearFinishedGameMatches,
        lobby: openGameRoomLobby,
        setMode: setGameExperienceMode,
        replay: replayGameSpeechTts,
        step: triggerGameAiStep,
        action: state.gameRoom.activeGame?.gameType === 'sandbox_rpg' ? submitSandboxAction : submitGameAction,
        schedule: scheduleGameAutoPlay,
        pause: pauseGameAutoPlay,
        stopVoice: stopGameTts,
        unlockVoice: () => {
          state.gameRoom.ttsNeedsGesture = false;
          ensureGameAudioEl();
          window.WerewolfAudio.unlock(state.gameRoom, werewolfAudioHooks());
        },
        setView: async (view) => {
          const gr = state.gameRoom;
          if (gr.loading || !gr.activeGame?.canToggleGodView) return;
          stopGameTts({ clearCache: true });
          gr.spectatorViewMode = view;
          await fetchGameById(gr.activeGame.gameId);
        },
        humanAction: submitWerewolfHumanAction,
      };
    }

    async function submitWerewolfHumanAction(payload) {
      const gr = state.gameRoom;
      const game = gr.activeGame;
      if (!game || game.gameType !== 'werewolf' || gr.stepping || gr.loading || gr.wwNeedsSync
        || !game.isHumanTurn || game.revision !== payload.revision) return;
      const epoch = gr.wwAudioEpoch || 0;
      const valid = () => gr.activeGame === game && (gr.wwAudioEpoch || 0) === epoch;
      const flight = {};
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      gr.wwActionFlight = flight;
      gr.wwActionAbort = controller;
      clearGameAutoPlayTimer();
      gr.stepping = true;
      gr.error = '';
      renderGameRoom();
      try {
        const data = await api(`/api/games/${encodeURIComponent(game.gameId)}/human-action`, {
          method: 'POST',
          ...(controller ? { signal: controller.signal } : {}),
          body: JSON.stringify(payload),
        });
        if (!valid()) return;
        if (data?.game) {
          if (gr.voiceEnabled && gr.experienceMode === 'voice') {
            window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
          } else {
            gr.activeGame = data.game;
            enqueueGameTtsForDiff(data.game);
          }
        }
      } catch (err) {
        if (!valid()) return;
        // Refresh the projection after stale submissions without automatically resending an action.
        try {
          const data = await api(`/api/games/${encodeURIComponent(game.gameId)}?view=auto`,
            controller ? { signal: controller.signal } : {});
          if (!valid()) return;
          if (data?.game) {
            if (gr.voiceEnabled && gr.experienceMode === 'voice') {
              window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
            } else gr.activeGame = data.game;
          }
        } catch (refreshError) {
          console.warn('[Werewolf] Failed to refresh after human action.', refreshError?.name || 'Error');
        }
        if (!valid()) return;
        gr.error = (err && err.message) || '操作提交失败，请确认最新阶段后重试。';
      } finally {
        if (gr.wwActionFlight === flight) {
          gr.wwActionFlight = null;
          gr.wwActionAbort = null;
        }
        gr.stepping = false;
        renderGameRoom();
        scheduleGameAutoPlay();
      }
    }

    const GAME_CUSTOM_WORD_PRESETS = [
      ['奶茶', '果茶'],
      ['微信', 'QQ'],
      ['咖啡', '奶茶'],
      ['猫', '狗'],
      ['苹果', '华为'],
      ['火锅', '麻辣烫'],
      ['高铁', '飞机'],
      ['篮球', '足球'],
      ['春节', '中秋'],
      ['可乐', '雪碧'],
      ['耳机', '音箱'],
      ['电影', '电视剧'],
    ];

    function renderGameLobbyInto(shell) {
      const gr = state.gameRoom;
      const historyGames = (gr.games || []).filter((game) => (game.gameType || 'undercover') === 'undercover');
      const onlineCount = (gr.agents || []).filter((a) => a && a.online).length;

      const header = document.createElement('div');
      header.className = 'game-header-bar';
      const crumb = document.createElement('div');
      crumb.className = 'game-breadcrumb';
      const titleStrong = document.createElement('strong');
      titleStrong.textContent = 'Agent 游戏房';
      const sep = document.createElement('span');
      sep.textContent = '›';
      const gameName = document.createElement('span');
      gameName.textContent = '谁是卧底';
      crumb.appendChild(titleStrong);
      crumb.appendChild(sep);
      crumb.appendChild(gameName);
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'btn-ghost-sm';
      refreshBtn.textContent = gr.loading ? '刷新中…' : '刷新';
      refreshBtn.disabled = gr.loading;
      refreshBtn.addEventListener('click', () => loadGameRoomList());
      header.appendChild(crumb);
      header.appendChild(refreshBtn);
      shell.appendChild(header);

      const setupCard = document.createElement('div');
      setupCard.className = 'game-card';
      const head = document.createElement('div');
      head.className = 'game-card-head';
      const h3 = document.createElement('h3');
      h3.className = 'game-card-title';
      h3.textContent = '开一局《谁是卧底》';
      const onlinePill = document.createElement('span');
      onlinePill.className = `game-pill${onlineCount > 0 ? ' is-win' : ''}`;
      onlinePill.textContent = onlineCount > 0
        ? `在线 Agent ${onlineCount} 位（每席独立隔离上下文）`
        : '暂无在线 Agent，无法开全 Agent 局';
      head.appendChild(h3);
      head.appendChild(onlinePill);
      setupCard.appendChild(head);

      const sub = document.createElement('p');
      sub.className = 'game-card-sub';
      sub.textContent = '程序裁判严格按席位隔离底牌与视角，AI 仅能发言与投票（无文件/无终端/无仓库权限）。';
      setupCard.appendChild(sub);

      const modeRow = document.createElement('div');
      modeRow.className = 'game-setup-row';
      const modeLabel = document.createElement('span');
      modeLabel.className = 'game-setup-label';
      modeLabel.textContent = '模式';
      const modeSeg = document.createElement('div');
      modeSeg.className = 'game-seg';
      for (const [val, label] of [['spectate', '全 Agent 竞赛（观战）'], ['play', '我来玩（1 人 + Agent）']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `game-seg-btn${gr.setupPlayMode === val ? ' active' : ''}`;
        b.textContent = label;
        b.addEventListener('click', () => {
          gr.setupPlayMode = val;
          if (val === 'play') {
            gr.setupWordMode = 'random';
          }
          syncGameCustomSeats();
          renderGameRoom();
        });
        modeSeg.appendChild(b);
      }
      modeRow.appendChild(modeLabel);
      modeRow.appendChild(modeSeg);
      setupCard.appendChild(modeRow);

      const countRow = document.createElement('div');
      countRow.className = 'game-setup-row';
      const countLabel = document.createElement('span');
      countLabel.className = 'game-setup-label';
      countLabel.textContent = '人数';
      const countSeg = document.createElement('div');
      countSeg.className = 'game-seg game-seg-wrap';
      for (const n of [3, 4, 5, 6, 7, 8]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `game-seg-btn${gr.setupSeatCount === n ? ' active' : ''}`;
        b.textContent = `${n} 人`;
        b.addEventListener('click', () => {
          const prevCount = gr.setupSeatCount;
          gr.setupSeatCount = n;
          if (n >= 6 && prevCount < 6) {
            gr.setupUndercoverCount = 2;
          } else if (n < 6) {
            gr.setupUndercoverCount = 1;
          }
          syncGameCustomSeats();
          renderGameRoom();
        });
        countSeg.appendChild(b);
      }
      countRow.appendChild(countLabel);
      countRow.appendChild(countSeg);
      setupCard.appendChild(countRow);

      if (gr.setupSeatCount >= 6) {
        const spyRow = document.createElement('div');
        spyRow.className = 'game-setup-row';
        const spyLabel = document.createElement('span');
        spyLabel.className = 'game-setup-label';
        spyLabel.textContent = '卧底数';
        const spySeg = document.createElement('div');
        spySeg.className = 'game-seg';
        for (const n of [1, 2]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `game-seg-btn${gr.setupUndercoverCount === n ? ' active' : ''}`;
          b.textContent = `${n} 名卧底`;
          b.addEventListener('click', () => {
            gr.setupUndercoverCount = n;
            renderGameRoom();
          });
          spySeg.appendChild(b);
        }
        spyRow.appendChild(spyLabel);
        spyRow.appendChild(spySeg);
        setupCard.appendChild(spyRow);
      }

      if (gr.setupPlayMode === 'spectate') {
        const wordRow = document.createElement('div');
        wordRow.className = 'game-setup-row';
        const wordLabel = document.createElement('span');
        wordLabel.className = 'game-setup-label';
        wordLabel.textContent = '词对';
        const wordSeg = document.createElement('div');
        wordSeg.className = 'game-seg';
        for (const [val, label] of [['random', '随机词库'], ['custom', '自定义词']]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `game-seg-btn${gr.setupWordMode === val ? ' active' : ''}`;
          b.textContent = label;
          b.addEventListener('click', () => {
            gr.setupWordMode = val;
            gr.error = '';
            renderGameRoom();
          });
          wordSeg.appendChild(b);
        }
        wordRow.appendChild(wordLabel);
        wordRow.appendChild(wordSeg);
        setupCard.appendChild(wordRow);

        if (gr.setupWordMode === 'custom') {
          const box = document.createElement('div');
          box.className = 'game-custom-words-box';

          const grid = document.createElement('div');
          grid.className = 'game-custom-words-grid';

          const civField = document.createElement('label');
          civField.className = 'game-custom-word-field';
          const civLbl = document.createElement('span');
          civLbl.className = 'game-custom-word-label';
          civLbl.textContent = '平民词';
          const civInput = document.createElement('input');
          civInput.type = 'text';
          civInput.className = 'game-custom-word-input';
          civInput.maxLength = 24;
          civInput.placeholder = '例如：奶茶';
          civInput.value = gr.setupCivilianWord || '';
          civInput.setAttribute('aria-label', '平民词');
          civInput.addEventListener('input', (e) => {
            gr.setupCivilianWord = e.target.value;
          });
          civField.appendChild(civLbl);
          civField.appendChild(civInput);

          const spyField = document.createElement('label');
          spyField.className = 'game-custom-word-field';
          const spyLbl = document.createElement('span');
          spyLbl.className = 'game-custom-word-label';
          spyLbl.textContent = '卧底词';
          const spyInput = document.createElement('input');
          spyInput.type = 'text';
          spyInput.className = 'game-custom-word-input';
          spyInput.maxLength = 24;
          spyInput.placeholder = '例如：果茶';
          spyInput.value = gr.setupUndercoverWord || '';
          spyInput.setAttribute('aria-label', '卧底词');
          spyInput.addEventListener('input', (e) => {
            gr.setupUndercoverWord = e.target.value;
          });
          spyField.appendChild(spyLbl);
          spyField.appendChild(spyInput);

          grid.appendChild(civField);
          grid.appendChild(spyField);
          box.appendChild(grid);

          const tools = document.createElement('div');
          tools.className = 'game-custom-words-tools';

          const swapBtn = document.createElement('button');
          swapBtn.type = 'button';
          swapBtn.className = 'btn-ghost-sm';
          swapBtn.textContent = '⇄ 互换';
          swapBtn.addEventListener('click', () => {
            const tmp = gr.setupCivilianWord;
            gr.setupCivilianWord = gr.setupUndercoverWord;
            gr.setupUndercoverWord = tmp;
            renderGameRoom();
          });

          const presetBtn = document.createElement('button');
          presetBtn.type = 'button';
          presetBtn.className = 'btn-ghost-sm';
          presetBtn.textContent = '🎲 灵感词对';
          presetBtn.addEventListener('click', () => {
            const total = GAME_CUSTOM_WORD_PRESETS.length;
            let idx = Math.floor(Math.random() * total);
            if (total > 1 && idx === gr.lastPresetWordPairIdx) {
              idx = (idx + 1 + Math.floor(Math.random() * (total - 1))) % total;
            }
            gr.lastPresetWordPairIdx = idx;
            const [cWord, uWord] = GAME_CUSTOM_WORD_PRESETS[idx];
            gr.setupCivilianWord = cWord;
            gr.setupUndercoverWord = uWord;
            gr.error = '';
            renderGameRoom();
          });

          tools.appendChild(swapBtn);
          tools.appendChild(presetBtn);
          box.appendChild(tools);

          const hint = document.createElement('p');
          hint.className = 'game-custom-words-hint';
          hint.textContent = '由你出题，全员 Agent 盲演推理；开局后不知道谁拿卧底词，仍可盲猜或切上帝视角。';
          box.appendChild(hint);

          setupCard.appendChild(box);
        }
      }

      const lineupRow = document.createElement('div');
      lineupRow.className = 'game-setup-row';
      const lineupLabel = document.createElement('span');
      lineupLabel.className = 'game-setup-label';
      lineupLabel.textContent = '阵容';
      const lineupControls = document.createElement('div');
      lineupControls.className = 'game-lineup-controls';
      const lineupSeg = document.createElement('div');
      lineupSeg.className = 'game-seg';
      for (const [val, label] of [['random', '随机混搭'], ['custom', '自选阵容']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `game-seg-btn${gr.setupLineupMode === val ? ' active' : ''}`;
        b.textContent = label;
        b.addEventListener('click', () => {
          gr.setupLineupMode = val;
          syncGameCustomSeats({ forceRemix: val === 'random' });
          renderGameRoom();
        });
        lineupSeg.appendChild(b);
      }
      const remixBtn = document.createElement('button');
      remixBtn.type = 'button';
      remixBtn.className = 'btn-ghost-sm';
      remixBtn.textContent = '🎲 随机换模型';
      remixBtn.title = '一键为各 AI 席位随机混搭不同模型';
      remixBtn.disabled = onlineCount === 0;
      remixBtn.addEventListener('click', () => {
        gr.setupLineupMode = 'random';
        syncGameCustomSeats({ forceRemix: true });
        renderGameRoom();
      });
      lineupControls.appendChild(lineupSeg);
      lineupControls.appendChild(remixBtn);
      lineupRow.appendChild(lineupLabel);
      lineupRow.appendChild(lineupControls);
      setupCard.appendChild(lineupRow);

      // Always display seat lineup (Agent + Model + Persona) so both random & custom modes are transparent and editable
      syncGameCustomSeats();
      const customWrap = document.createElement('div');
      customWrap.className = 'game-custom-list';
      const onlineAgents = (gr.agents || []).filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
      const personas = gr.personas || [];
      if (gr.setupPlayMode === 'play') {
        const humanRow = document.createElement('div');
        humanRow.className = 'game-custom-seat-row is-human-seat';
        const hTag = document.createElement('span');
        hTag.className = 'game-custom-seat-tag';
        hTag.textContent = '#1 人类';
        const hNote = document.createElement('span');
        hNote.className = 'game-custom-human-note';
        hNote.textContent = '由你亲自参战（发言与投票）';
        const toSpectateBtn = document.createElement('button');
        toSpectateBtn.type = 'button';
        toSpectateBtn.className = 'btn-ghost-sm';
        toSpectateBtn.textContent = '切为全 Agent';
        toSpectateBtn.addEventListener('click', () => {
          gr.setupPlayMode = 'spectate';
          syncGameCustomSeats();
          renderGameRoom();
        });
        humanRow.appendChild(hTag);
        humanRow.appendChild(hNote);
        humanRow.appendChild(toSpectateBtn);
        customWrap.appendChild(humanRow);
      }
      gr.setupCustomSeats.forEach((seatCfg, idx) => {
        const row = document.createElement('div');
        row.className = 'game-custom-seat-row';
        const tag = document.createElement('span');
        tag.className = 'game-custom-seat-tag';
        const displaySeatNum = gr.setupPlayMode === 'play' ? idx + 2 : idx + 1;
        tag.textContent = `#${displaySeatNum} AI`;

        const hostSel = document.createElement('select');
        hostSel.className = 'game-custom-select game-custom-host-select';
        hostSel.setAttribute('aria-label', `第 ${displaySeatNum} 席 Agent`);
        if (onlineAgents.length === 0) {
          const emptyOpt = document.createElement('option');
          emptyOpt.value = '';
          emptyOpt.textContent = '暂无在线 Agent';
          hostSel.appendChild(emptyOpt);
          hostSel.value = '';
          hostSel.disabled = true;
        } else {
          for (const a of onlineAgents) {
            const opt = document.createElement('option');
            opt.value = a.hostId;
            const typeLbl = formatGameAdapterLabel({ adapterType: a.adapterType, hostId: a.hostId, kind: 'ai' });
            opt.textContent = a.displayName && a.displayName !== typeLbl
              ? `${typeLbl} · ${a.displayName}`
              : typeLbl;
            hostSel.appendChild(opt);
          }
          if (!onlineAgents.some((a) => a.hostId === seatCfg.hostId)) {
            seatCfg.hostId = onlineAgents[idx % onlineAgents.length].hostId;
          }
          hostSel.value = seatCfg.hostId;
          hostSel.disabled = false;
        }

        const modelSel = document.createElement('select');
        modelSel.className = 'game-custom-select game-custom-model-select';
        modelSel.setAttribute('aria-label', `第 ${displaySeatNum} 席模型`);
        const pickedAgent = onlineAgents.find((a) => a.hostId === seatCfg.hostId);
        const models = pickedAgent ? extractGameAgentModels(pickedAgent) : [];
        if (!pickedAgent) {
          const emptyModelOpt = document.createElement('option');
          emptyModelOpt.value = '';
          emptyModelOpt.textContent = '无可用模型';
          modelSel.appendChild(emptyModelOpt);
          modelSel.value = '';
          modelSel.disabled = true;
        } else {
          if (models.length === 0) {
            const defOpt = document.createElement('option');
            defOpt.value = pickedAgent.defaultModel || '';
            defOpt.textContent = pickedAgent.defaultModel || '自动分配模型';
            modelSel.appendChild(defOpt);
          } else {
            for (const m of models) {
              const opt = document.createElement('option');
              opt.value = m;
              opt.textContent = m;
              modelSel.appendChild(opt);
            }
          }
          if (seatCfg.model && models.length > 0 && !models.includes(seatCfg.model)) {
            const extraOpt = document.createElement('option');
            extraOpt.value = seatCfg.model;
            extraOpt.textContent = seatCfg.model;
            modelSel.appendChild(extraOpt);
          }
          if (!seatCfg.model && models.length > 0) {
            seatCfg.model = models[idx % models.length];
          }
          modelSel.value = seatCfg.model || (models[0] || '');
          modelSel.disabled = false;
        }

        const personaSel = document.createElement('select');
        personaSel.className = 'game-custom-select game-custom-persona-select';
        personaSel.setAttribute('aria-label', `第 ${displaySeatNum} 席人设`);
        for (const p of personas) {
          const opt = document.createElement('option');
          opt.value = p.name;
          opt.textContent = p.name;
          personaSel.appendChild(opt);
        }
        personaSel.value = seatCfg.persona || (personas[0] ? personas[0].name : '');

        hostSel.addEventListener('change', () => {
          gr.setupLineupMode = 'custom';
          seatCfg.hostId = hostSel.value;
          const nextA = onlineAgents.find((a) => a.hostId === seatCfg.hostId);
          const nextModels = nextA ? extractGameAgentModels(nextA) : [];
          seatCfg.model = nextA ? (nextModels[0] || nextA.defaultModel || '') : '';
          renderGameRoom();
        });
        modelSel.addEventListener('change', () => {
          gr.setupLineupMode = 'custom';
          seatCfg.model = modelSel.value;
        });
        personaSel.addEventListener('change', () => {
          gr.setupLineupMode = 'custom';
          seatCfg.persona = personaSel.value;
        });

        row.appendChild(tag);
        row.appendChild(hostSel);
        row.appendChild(modelSel);
        row.appendChild(personaSel);
        customWrap.appendChild(row);
      });
      setupCard.appendChild(customWrap);

      const startRow = document.createElement('div');
      startRow.className = 'game-action-row';
      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'btn-primary';
      startBtn.textContent = gr.loading
        ? '发牌中…'
        : (onlineAgents.length === 0 ? '暂无在线 Agent，无法开全 Agent 局' : '立即开局');
      startBtn.disabled = gr.loading || onlineAgents.length === 0;
      startBtn.addEventListener('click', () => createAndOpenGame());
      startRow.appendChild(startBtn);
      setupCard.appendChild(startRow);
      shell.appendChild(setupCard);

      const histCard = document.createElement('div');
      histCard.className = 'game-card';
      const histHead = document.createElement('div');
      histHead.className = 'game-card-head';
      const histTitle = document.createElement('h3');
      histTitle.className = 'game-card-title';
      histTitle.textContent = `历史局次（${historyGames.length}）`;
      histHead.appendChild(histTitle);
      const finishedGames = historyGames.filter((g) => g && g.phase === 'finished');
      if (finishedGames.length > 0) {
        const clearFinishedBtn = document.createElement('button');
        clearFinishedBtn.type = 'button';
        clearFinishedBtn.className = 'btn-ghost-sm game-clear-finished-btn';
        clearFinishedBtn.textContent = `清空已结束（${finishedGames.length}）`;
        clearFinishedBtn.title = '清空所有已结束的历史对局（保留进行中对局）';
        clearFinishedBtn.addEventListener('click', async () => {
          const ok = window.confirm(`确认清空 ${finishedGames.length} 局已结束对局？（不会删除进行中的对局）`);
          if (!ok) return;
          clearFinishedBtn.disabled = true;
          await clearFinishedGameMatches(gr.activeGameType || 'undercover');
        });
        histHead.appendChild(clearFinishedBtn);
      }
      histCard.appendChild(histHead);

      const histList = document.createElement('div');
      histList.className = 'game-history-list';
      if (historyGames.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'game-card-sub';
        empty.textContent = '还没有开过局，点上方「立即开局」来第一局吧！';
        histList.appendChild(empty);
      } else {
        for (const item of historyGames) {
          const row = document.createElement('div');
          row.className = 'game-history-item';
          const main = document.createElement('div');
          main.className = 'game-history-main';
          const t = document.createElement('div');
          t.className = 'game-history-title';
          const spyPart = Number(item.undercoverCount) > 1 ? ` · ${item.undercoverCount}卧底` : '';
          t.textContent = `${formatGameTopTitle(item)} · ${item.playMode === 'play' ? '我来玩' : '观战竞赛'} · ${item.seatCount}人${spyPart}`;
          const meta = document.createElement('div');
          meta.className = 'game-history-meta';
          const phaseTxt = item.phase === 'finished'
            ? (item.winner === 'undercover' ? '已结束 · 卧底胜' : '已结束 · 平民胜')
            : `进行中 · 第 ${item.round} 轮`;
          const lineupTxt = Array.isArray(item.seatLabels)
            ? item.seatLabels.map((s) => formatGameSeatPrimaryName(s)).filter(Boolean).join(' / ')
            : '';
          meta.textContent = `${phaseTxt}${lineupTxt ? ` · ${lineupTxt}` : ''}`;
          main.appendChild(t);
          main.appendChild(meta);
          main.addEventListener('click', () => {
            gr.activeGame = null;
            openGameMatch(item.gameId);
          });

          const acts = document.createElement('div');
          acts.className = 'game-history-actions';
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'btn-secondary';
          openBtn.textContent = item.phase === 'finished' ? '复盘' : '进入';
          openBtn.addEventListener('click', () => {
            gr.activeGame = null;
            openGameMatch(item.gameId);
          });
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn-ghost-sm';
          delBtn.textContent = '删除';
          delBtn.addEventListener('click', async () => {
            delBtn.disabled = true;
            await deleteGameMatch(item.gameId);
          });
          acts.appendChild(openBtn);
          acts.appendChild(delBtn);
          row.appendChild(main);
          row.appendChild(acts);
          histList.appendChild(row);
        }
      }
      histCard.appendChild(histList);
      shell.appendChild(histCard);
    }

    const GAME_PERSONA_ORDER = ['logic', 'direct', 'actor', 'cautious', 'counter'];

    function resolveGamePersonaKey(seat) {
      if (!seat) return 'logic';
      if (seat.kind === 'moderator') return 'moderator';
      if (seat.kind === 'human') return 'human';
      const raw = String(seat.persona || '').trim().toLowerCase();
      if (raw.includes('逻辑') || raw === 'logic') return 'logic';
      if (raw.includes('直球') || raw === 'direct') return 'direct';
      if (raw.includes('演戏') || raw === 'actor') return 'actor';
      if (raw.includes('谨慎') || raw === 'cautious') return 'cautious';
      if (raw.includes('反咬') || raw === 'counter') return 'counter';
      const num = Math.max(1, Number(seat.seatNumber) || 1);
      return GAME_PERSONA_ORDER[(num - 1) % GAME_PERSONA_ORDER.length];
    }

    function formatGameSeatSubtitle(s) {
      if (!s) return '';
      if (s.kind === 'human') return s.hostDisplayName || '人类玩家';
      const agentLabel = formatGameAdapterLabel(s);
      if (agentLabel === '规则机器人') return s.persona || '内置替补';
      return s.model || '待同步模型';
    }

    function svgEl(tag, attrs = {}) {
      const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, String(v));
      }
      return el;
    }

    function createGamePersonaAvatarSvg(personaKey) {
      const svg = svgEl('svg', {
        viewBox: '0 0 48 48',
        fill: 'none',
        class: 'game-persona-svg',
        'aria-hidden': 'true',
      });
      // Soft geometric backdrop badge
      svg.appendChild(svgEl('circle', { cx: 24, cy: 24, r: 22, class: 'gp-bg' }));

      if (personaKey === 'logic') {
        // 逻辑派: crisp head + geometric glasses + analytical brow
        svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
        svg.appendChild(svgEl('circle', { cx: 24, cy: 20, r: 9.5, class: 'gp-head' }));
        svg.appendChild(svgEl('rect', { x: 15.5, y: 17.5, width: 7, height: 5, rx: 1.8, class: 'gp-stroke', 'stroke-width': 1.8 }));
        svg.appendChild(svgEl('rect', { x: 25.5, y: 17.5, width: 7, height: 5, rx: 1.8, class: 'gp-stroke', 'stroke-width': 1.8 }));
        svg.appendChild(svgEl('line', { x1: 22.5, y1: 20, x2: 25.5, y2: 20, class: 'gp-stroke', 'stroke-width': 1.6 }));
        svg.appendChild(svgEl('circle', { cx: 19, cy: 20, r: 1.2, class: 'gp-eye' }));
        svg.appendChild(svgEl('circle', { cx: 29, cy: 20, r: 1.2, class: 'gp-eye' }));
        svg.appendChild(svgEl('line', { x1: 20.5, y1: 25.3, x2: 27.5, y2: 25.3, class: 'gp-stroke', 'stroke-width': 1.6, 'stroke-linecap': 'round' }));
      } else if (personaKey === 'direct') {
        // 直球派: dynamic spiky crest + bright eyes + confident open smile
        svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
        svg.appendChild(svgEl('path', { d: 'M15 16l4-6 5 4 5-4 4 6', class: 'gp-accent-fill' }));
        svg.appendChild(svgEl('circle', { cx: 24, cy: 21, r: 9, class: 'gp-head' }));
        svg.appendChild(svgEl('circle', { cx: 20.5, cy: 20, r: 1.7, class: 'gp-eye' }));
        svg.appendChild(svgEl('circle', { cx: 27.5, cy: 20, r: 1.7, class: 'gp-eye' }));
        svg.appendChild(svgEl('path', { d: 'M19.5 24.5c1.3 2.2 7.7 2.2 9 0', class: 'gp-stroke', 'stroke-width': 1.9, 'stroke-linecap': 'round' }));
      } else if (personaKey === 'actor') {
        // 爱演戏: theatrical half-mask + playful wink + star glint
        svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
        svg.appendChild(svgEl('circle', { cx: 24, cy: 21, r: 9.2, class: 'gp-head' }));
        svg.appendChild(svgEl('path', { d: 'M14.5 18.5c2.5-2.8 6.5-2.6 9.5-.8 3-1.8 7-2 9.5.8-.7 3.4-3.4 4.6-6.2 4.2-1.4-.2-2.4-.9-3.3-1.8-.9.9-1.9 1.6-3.3 1.8-2.8.4-5.5-.8-6.2-4.2z', class: 'gp-accent-fill' }));
        svg.appendChild(svgEl('circle', { cx: 20, cy: 19.6, r: 1.3, class: 'gp-head' }));
        svg.appendChild(svgEl('path', { d: 'M26.5 19.8c1-.9 2.2-.9 3.2 0', class: 'gp-head-stroke', 'stroke-width': 1.6, 'stroke-linecap': 'round' }));
        svg.appendChild(svgEl('path', { d: 'M20.5 25.5c1.8 1.5 5.2 1.5 7 0', class: 'gp-stroke', 'stroke-width': 1.7, 'stroke-linecap': 'round' }));
        svg.appendChild(svgEl('path', { d: 'M36 10l1 2.2 2.2 1-2.2 1-1 2.2-1-2.2-2.2-1 2.2-1z', class: 'gp-accent-fill' }));
      } else if (personaKey === 'cautious') {
        // 谨慎派: hooded silhouette + observant eyes + steady expression
        svg.appendChild(svgEl('path', { d: 'M11 40c1-8.5 5.5-25 13-25s12 16.5 13 25', class: 'gp-body' }));
        svg.appendChild(svgEl('circle', { cx: 24, cy: 21.5, r: 8.2, class: 'gp-head' }));
        svg.appendChild(svgEl('path', { d: 'M16.5 18.5h15', class: 'gp-stroke', 'stroke-width': 1.5, 'stroke-linecap': 'round' }));
        svg.appendChild(svgEl('circle', { cx: 20.8, cy: 21.5, r: 1.4, class: 'gp-eye' }));
        svg.appendChild(svgEl('circle', { cx: 27.2, cy: 21.5, r: 1.4, class: 'gp-eye' }));
        svg.appendChild(svgEl('path', { d: 'M21.5 25.8h5', class: 'gp-stroke', 'stroke-width': 1.6, 'stroke-linecap': 'round' }));
      } else if (personaKey === 'counter') {
        // 反咬派: sharp fox-like geometric ears + keen angled eyes + sly grin
        svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
        svg.appendChild(svgEl('polygon', { points: '15,18 14,9 21,14', class: 'gp-accent-fill' }));
        svg.appendChild(svgEl('polygon', { points: '33,18 34,9 27,14', class: 'gp-accent-fill' }));
        svg.appendChild(svgEl('circle', { cx: 24, cy: 21, r: 9, class: 'gp-head' }));
        svg.appendChild(svgEl('path', { d: 'M18 18.2l4 1.3M30 18.2l-4 1.3', class: 'gp-stroke', 'stroke-width': 1.7, 'stroke-linecap': 'round' }));
        svg.appendChild(svgEl('circle', { cx: 20.5, cy: 20.6, r: 1.4, class: 'gp-eye' }));
        svg.appendChild(svgEl('circle', { cx: 27.5, cy: 20.6, r: 1.4, class: 'gp-eye' }));
        svg.appendChild(svgEl('path', { d: 'M20 25.5c2.2 1.2 5.4.8 7.5-1', class: 'gp-stroke', 'stroke-width': 1.8, 'stroke-linecap': 'round' }));
      } else if (personaKey === 'human') {
        // 人类玩家: warm crown crest + friendly eyes + bright smile
        svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
        svg.appendChild(svgEl('path', { d: 'M17 13.5l2.5-4 4.5 3 4.5-3 2.5 4z', class: 'gp-accent-fill' }));
        svg.appendChild(svgEl('circle', { cx: 24, cy: 21, r: 9, class: 'gp-head' }));
        svg.appendChild(svgEl('circle', { cx: 20.5, cy: 20.2, r: 1.5, class: 'gp-eye' }));
        svg.appendChild(svgEl('circle', { cx: 27.5, cy: 20.2, r: 1.5, class: 'gp-eye' }));
        svg.appendChild(svgEl('path', { d: 'M19.8 24.4c1.4 2 7 2 8.4 0', class: 'gp-stroke', 'stroke-width': 1.8, 'stroke-linecap': 'round' }));
      } else {
        // moderator / host mic icon
        svg.appendChild(svgEl('rect', { x: 19, y: 11, width: 10, height: 15, rx: 5, class: 'gp-accent-fill' }));
        svg.appendChild(svgEl('path', { d: 'M15 22a9 9 0 0 0 18 0M24 31v5M19 36h10', class: 'gp-stroke', 'stroke-width': 2.2, 'stroke-linecap': 'round' }));
      }
      return svg;
    }

    function createGameWaveBars() {
      const wrap = document.createElement('span');
      wrap.className = 'game-wave-bars';
      wrap.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < 4; i += 1) {
        const bar = document.createElement('i');
        wrap.appendChild(bar);
      }
      return wrap;
    }

    function createGameThinkingDots() {
      const wrap = document.createElement('span');
      wrap.className = 'game-thinking-dots';
      wrap.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < 3; i += 1) {
        const dot = document.createElement('i');
        wrap.appendChild(dot);
      }
      return wrap;
    }

    function renderGameMatchInto(shell, g) {
      const gr = state.gameRoom;
      const isFinished = g.phase === 'finished';
      const isVoiceMode = gr.experienceMode !== 'text';
      const canToggleGod = g.canToggleGodView && !isFinished;
      const seatById = new Map((g.seats || []).map((s) => [s.seatId, s]));

      // Determine which seat is currently thinking (AI turn in flight)
      let thinkingSeatId = '';
      if (!isFinished && gr.stepping && !g.isHumanTurn) {
        if ((g.phase === 'speaking' || g.phase === 'pk_speaking') && g.currentSpeakerSeatId) {
          thinkingSeatId = g.currentSpeakerSeatId;
        } else if (g.phase === 'voting' || g.phase === 'pk_voting') {
          thinkingSeatId = g.nextVoterSeatId || g.nextActionableSeatId || '';
        }
      }
      const pkCandidateSet = new Set(Array.isArray(g.pkCandidates) ? g.pkCandidates : []);

      const header = document.createElement('div');
      header.className = 'game-header-bar';
      const leftGroup = document.createElement('div');
      leftGroup.className = 'game-breadcrumb';
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'btn-ghost-sm';
      backBtn.textContent = '← 大厅';
      backBtn.addEventListener('click', () => {
        gr.failedTurn = null;
        gr.error = '';
        openGameRoomLobby();
      });
      const strong = document.createElement('strong');
      strong.textContent = formatGameTopTitle(g);
      const phasePill = document.createElement('span');
      phasePill.className = `game-pill${isFinished ? ' is-win' : (g.phase === 'pk_speaking' || g.phase === 'pk_voting' ? ' is-pk' : ' is-live')}`;
      const phaseMap = {
        speaking: `第 ${g.round} 轮 · 轮流描述`,
        voting: `第 ${g.round} 轮 · 投票`,
        pk_speaking: `第 ${g.round} 轮 · 平票 PK 辩解`,
        pk_voting: `第 ${g.round} 轮 · 平票 PK 重投`,
        reveal_vote: `第 ${g.round} 轮 · 唱票结果`,
        finished: g.winner === 'undercover' ? '终局 · 卧底获胜' : '终局 · 平民获胜',
      };
      phasePill.textContent = phaseMap[g.phase] || g.phase;
      leftGroup.appendChild(backBtn);
      leftGroup.appendChild(strong);
      leftGroup.appendChild(phasePill);
      if (g.isCustomWord) {
        const customWordPill = document.createElement('span');
        customWordPill.className = 'game-pill game-pill-custom-word';
        customWordPill.textContent = '🎯 自定义词';
        leftGroup.appendChild(customWordPill);
      }

      const rightGroup = document.createElement('div');
      rightGroup.className = 'game-playback-group';

      // Dual-mode segmented switcher: Voice Stage vs Text Timeline
      const modeSeg = document.createElement('div');
      modeSeg.className = 'game-seg game-mode-seg';
      modeSeg.setAttribute('role', 'tablist');
      modeSeg.setAttribute('aria-label', '游戏房体验模式');
      for (const [mKey, mLbl] of [['voice', '🎙 语音版'], ['text', '📝 文字版']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.role = 'tab';
        const active = (isVoiceMode && mKey === 'voice') || (!isVoiceMode && mKey === 'text');
        b.setAttribute('aria-selected', String(active));
        b.className = `game-seg-btn${active ? ' active' : ''}`;
        b.textContent = mLbl;
        b.addEventListener('click', () => setGameExperienceMode(mKey));
        modeSeg.appendChild(b);
      }
      rightGroup.appendChild(modeSeg);

      if (canToggleGod) {
        const seg = document.createElement('div');
        seg.className = 'game-seg';
        for (const [mode, lbl] of [['blind', '盲猜视角'], ['god', '上帝视角']]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `game-seg-btn${gr.spectatorViewMode === mode ? ' active' : ''}`;
          b.textContent = lbl;
          b.addEventListener('click', () => {
            if (gr.spectatorViewMode === mode) return;
            gr.spectatorViewMode = mode;
            fetchGameById(g.gameId);
          });
          seg.appendChild(b);
        }
        rightGroup.appendChild(seg);
      }
      if (g.playMode === 'play' && !isFinished) {
        const leaveBtn = document.createElement('button');
        leaveBtn.type = 'button';
        leaveBtn.className = 'btn-ghost-sm';
        leaveBtn.textContent = '切为观战';
        leaveBtn.addEventListener('click', () => submitGameAction({ type: 'switch_to_spectate' }));
        rightGroup.appendChild(leaveBtn);
      } else if (g.playMode === 'spectate' && !isFinished) {
        const firstAliveAi = (g.seats || []).find((s) => s && s.kind === 'ai' && s.alive);
        if (firstAliveAi) {
          const joinBtn = document.createElement('button');
          joinBtn.type = 'button';
          joinBtn.className = 'btn-ghost-sm';
          joinBtn.textContent = '🙋 切为人类';
          joinBtn.title = `接管 ${firstAliveAi.seatNumber} 号存活 AI 席位亲自参战（也可点下方任意存活席位卡片上的「接管」）`;
          joinBtn.disabled = gr.stepping;
          joinBtn.addEventListener('click', () => submitGameAction({
            type: 'take_over_seat',
            seatId: firstAliveAi.seatId,
          }));
          rightGroup.appendChild(joinBtn);
        }
      }
      rightGroup.appendChild(window.GameAudioControls.stopButton(gr, () => {
        pauseGameAutoPlay();
        stopGameTts();
        renderGameRoom();
      }));
      header.appendChild(leftGroup);
      header.appendChild(rightGroup);
      shell.appendChild(header);

      // Prominent audio unlock banner when mobile browser blocks autoplay in voice mode
      if (isVoiceMode && gr.ttsNeedsGesture) {
        const unlockBanner = document.createElement('button');
        unlockBanner.type = 'button';
        unlockBanner.className = 'game-audio-unlock-banner';
        const unlockIcon = document.createElement('span');
        unlockIcon.className = 'game-audio-unlock-icon';
        unlockIcon.textContent = '🔊';
        const unlockText = document.createElement('span');
        unlockText.textContent = '浏览器拦截了自动播音 — 点击此处一键开启声音';
        unlockBanner.appendChild(unlockIcon);
        unlockBanner.appendChild(unlockText);
        unlockBanner.addEventListener('click', () => {
          gr.ttsNeedsGesture = false;
          ensureGameAudioEl();
          const lastSpeech = g.speeches && g.speeches.length > 0 ? g.speeches[g.speeches.length - 1] : null;
          if (lastSpeech) {
            replayGameSpeechTts(g.gameId, lastSpeech);
          } else {
            renderGameRoom();
            scheduleGameAutoPlay();
          }
        });
        shell.appendChild(unlockBanner);
      }

      if (g.myWord && !isFinished) {
        const wordCard = document.createElement('div');
        wordCard.className = 'game-word-card';
        const left = document.createElement('div');
        const lbl = document.createElement('span');
        lbl.className = 'game-card-sub';
        lbl.textContent = '你的词语（防偷看，点击切换）： ';
        const secret = document.createElement('span');
        secret.className = 'game-word-secret';
        secret.textContent = gr.wordVisible ? g.myWord : '●●●●';
        left.appendChild(lbl);
        left.appendChild(secret);
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'btn-secondary';
        toggleBtn.textContent = gr.wordVisible ? '隐藏词语' : '查看词语';
        toggleBtn.addEventListener('click', () => {
          gr.wordVisible = !gr.wordVisible;
          renderGameRoom();
        });
        wordCard.appendChild(left);
        wordCard.appendChild(toggleBtn);
        shell.appendChild(wordCard);
      }

      if (g.wordPair && (g.viewMode === 'god' || isFinished)) {
        const banner = document.createElement('div');
        banner.className = 'game-round-banner';
        banner.textContent = `底牌揭晓：平民词「${g.wordPair.civilianWord}」 vs 卧底词「${g.wordPair.undercoverWord}」${g.winReason ? ` · ${g.winReason}` : ''}`;
        shell.appendChild(banner);
      }

      if (g.playMode === 'spectate' && !isFinished) {
        const pb = document.createElement('div');
        pb.className = `game-playback-bar${isVoiceMode ? ' is-voice-bar' : ''}`;
        const g1 = document.createElement('div');
        g1.className = 'game-playback-group';
        const playPauseBtn = document.createElement('button');
        playPauseBtn.type = 'button';
        playPauseBtn.className = 'btn-primary';
        playPauseBtn.textContent = gr.autoPlay ? '⏸ 暂停' : '▶ 自动播放';
        playPauseBtn.addEventListener('click', () => {
          if (gr.autoPlay) {
            pauseGameAutoPlay();
            renderGameRoom();
          } else {
            gr.autoPlay = true;
            if (isVoiceMode) {
              ensureGameAudioEl();
              gr.ttsNeedsGesture = false;
            }
            renderGameRoom();
            triggerGameAiStep();
          }
        });
        const stepBtn = document.createElement('button');
        stepBtn.type = 'button';
        stepBtn.className = 'btn-secondary';
        stepBtn.textContent = gr.stepping ? 'AI 思考中…' : '⏭ 单步推进';
        stepBtn.disabled = gr.stepping;
        stepBtn.addEventListener('click', () => {
          pauseGameAutoPlay();
          if (isVoiceMode) {
            ensureGameAudioEl();
            gr.ttsNeedsGesture = false;
          }
          triggerGameAiStep();
        });
        g1.appendChild(playPauseBtn);
        g1.appendChild(stepBtn);

        const g2 = document.createElement('div');
        g2.className = 'game-playback-group';
        if (isVoiceMode) {
          const paceHint = document.createElement('span');
          paceHint.className = 'game-pill is-live';
          paceHint.textContent = gr.ttsPlaying ? '🎙 正在播报中' : '🎙 语音驱动节奏';
          g2.appendChild(paceHint);
        } else {
          const spdSeg = document.createElement('div');
          spdSeg.className = 'game-seg';
          for (const [ms, lbl] of [[2800, '慢'], [1800, '中'], [900, '快']]) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `game-seg-btn${gr.speedMs === ms ? ' active' : ''}`;
            b.textContent = lbl;
            b.addEventListener('click', () => {
              gr.speedMs = ms;
              renderGameRoom();
            });
            spdSeg.appendChild(b);
          }
          g2.appendChild(spdSeg);
        }
        pb.appendChild(g1);
        pb.appendChild(g2);
        shell.appendChild(pb);
      }

      // Voice Stage Mode: Spotlight Live Subtitle Card
      if (isVoiceMode) {
        const lastSpeech = g.speeches && g.speeches.length > 0 ? g.speeches[g.speeches.length - 1] : null;
        const lastRoundResult = g.roundResults && g.roundResults.length > 0 ? g.roundResults[g.roundResults.length - 1] : null;
        const thinkingSeat = thinkingSeatId ? seatById.get(thinkingSeatId) : null;
        const speakingSeat = gr.ttsPlaying && gr.ttsSpeakingSeatId ? seatById.get(gr.ttsSpeakingSeatId) : null;

        let spotPersonaKey = 'moderator';
        let spotAuthor = '游戏舞台';
        let spotMeta = `第 ${g.round} 轮`;
        let spotText = g.playMode === 'spectate'
          ? '点击上方「▶ 自动播放」或「⏭ 单步推进」，开启沉浸语音舞台。'
          : '对局已就绪，等待首位玩家发言…';
        let spotState = 'idle'; // 'speaking' | 'thinking' | 'idle'
        let spotReplaySpeech = lastSpeech;

        if (gr.ttsPlaying && gr.ttsSpeakingText) {
          spotState = 'speaking';
          spotPersonaKey = speakingSeat
            ? resolveGamePersonaKey(speakingSeat)
            : resolveGamePersonaKey({ kind: gr.ttsSpeakingKind || 'moderator', persona: gr.ttsSpeakingPersona, seatNumber: gr.ttsSpeakingSeatNumber });
          spotAuthor = speakingSeat
            ? formatGameSeatPrimaryName(speakingSeat, { includeSeatNumber: true })
            : (gr.ttsSpeakingAuthor || '法官主持');
          spotMeta = gr.ttsSpeakingPersona || (speakingSeat ? (speakingSeat.persona || '发言中') : '语音播报');
          spotText = gr.ttsSpeakingText;
        } else if (thinkingSeat) {
          spotState = 'thinking';
          spotPersonaKey = resolveGamePersonaKey(thinkingSeat);
          spotAuthor = formatGameSeatPrimaryName(thinkingSeat, { includeSeatNumber: true });
          spotMeta = thinkingSeat.persona || (g.phase === 'voting' || g.phase === 'pk_voting' ? '准备投票' : '组织措辞');
          spotText = g.phase === 'pk_voting'
            ? '正在结合平票 PK 辩解进行重投…'
            : (g.phase === 'pk_speaking'
              ? '正在准备平票 PK 辩解拉票…'
              : (g.phase === 'voting' ? '正在权衡场上线索，准备投出关键一票…' : '正在组织本轮描述…'));
        } else if (isFinished) {
          spotPersonaKey = 'moderator';
          spotAuthor = g.winner === 'undercover' ? '🏆 卧底阵营获胜' : '🏆 平民阵营获胜';
          spotMeta = '终局播报';
          spotText = g.winReason || '本局已结束，可查看下方复盘或原阵容再来一局。';
        } else if (g.phase === 'reveal_vote' && lastRoundResult) {
          spotPersonaKey = 'moderator';
          spotAuthor = '法官唱票';
          spotMeta = `第 ${lastRoundResult.round} 轮`;
          spotText = lastRoundResult.summary;
        } else if (lastSpeech) {
          const lsSeat = seatById.get(lastSpeech.seatId) || null;
          spotPersonaKey = lsSeat ? resolveGamePersonaKey(lsSeat) : resolveGamePersonaKey({ seatNumber: lastSpeech.seatNumber });
          spotAuthor = lsSeat
            ? formatGameSeatPrimaryName(lsSeat, { includeSeatNumber: true })
            : (lastSpeech.seatLabel || `${lastSpeech.seatNumber}号`);
          spotMeta = `${lsSeat && lsSeat.persona ? `${lsSeat.persona} · ` : ''}第 ${lastSpeech.round} 轮`;
          spotText = lastSpeech.text;
        }

        const spotlight = document.createElement('div');
        spotlight.className = `game-stage-spotlight persona-${spotPersonaKey}${spotState === 'speaking' ? ' is-speaking' : ''}${spotState === 'thinking' ? ' is-thinking' : ''}`;

        const spHead = document.createElement('div');
        spHead.className = 'game-spotlight-head';

        const spAvatarWrap = document.createElement('div');
        spAvatarWrap.className = 'game-avatar-wrap is-spotlight';
        if (spotState === 'speaking') {
          const ring = document.createElement('span');
          ring.className = 'game-avatar-ring';
          spAvatarWrap.appendChild(ring);
        }
        spAvatarWrap.appendChild(createGamePersonaAvatarSvg(spotPersonaKey));

        const spWho = document.createElement('div');
        spWho.className = 'game-spotlight-who';
        const spNameRow = document.createElement('div');
        spNameRow.className = 'game-spotlight-name-row';
        const spName = document.createElement('strong');
        spName.className = 'game-spotlight-author';
        spName.textContent = spotAuthor;
        spNameRow.appendChild(spName);
        if (spotState === 'speaking') {
          spNameRow.appendChild(createGameWaveBars());
        } else if (spotState === 'thinking') {
          spNameRow.appendChild(createGameThinkingDots());
        }
        const spMetaEl = document.createElement('span');
        spMetaEl.className = 'game-spotlight-meta';
        spMetaEl.textContent = spotMeta;
        spWho.appendChild(spNameRow);
        spWho.appendChild(spMetaEl);

        spHead.appendChild(spAvatarWrap);
        spHead.appendChild(spWho);

        if (spotReplaySpeech) {
          const spReplayBtn = document.createElement('button');
          spReplayBtn.type = 'button';
          spReplayBtn.className = 'game-speech-play-btn game-spotlight-replay';
          spReplayBtn.textContent = spotState === 'speaking' ? '🔊 播报中' : '🔊 重听';
          spReplayBtn.addEventListener('click', () => replayGameSpeechTts(g.gameId, spotReplaySpeech));
          spHead.appendChild(spReplayBtn);
        }

        const spBubble = document.createElement('div');
        spBubble.className = 'game-spotlight-text';
        spBubble.textContent = spotText;

        spotlight.appendChild(spHead);
        spotlight.appendChild(spBubble);
        shell.appendChild(spotlight);
      }

      // Roundtable Stage Grid (Voice) OR Compact Status Strip (Text)
      const grid = document.createElement('div');
      grid.className = `game-table-grid${isVoiceMode ? ' is-stage' : ' is-compact'}`;
      const isHumanVoting = (g.phase === 'voting' || g.phase === 'pk_voting') && g.isHumanTurn;
      const validVoteTargetSet = new Set((g.validVoteTargets || []).map((t) => t.seatId));
      for (const s of g.seats) {
        const pKey = resolveGamePersonaKey(s);
        const isCurrentSpeaker = (g.phase === 'speaking' || g.phase === 'pk_speaking') && g.currentSpeakerSeatId === s.seatId;
        const isPkCandidate = pkCandidateSet.has(s.seatId);
        const isVoiceSpeaking = Boolean(gr.ttsPlaying && gr.ttsSpeakingSeatId === s.seatId);
        const isThinking = Boolean(thinkingSeatId && thinkingSeatId === s.seatId);
        const isWinner = Boolean(
          isFinished && s.role && (
            (g.winner === 'undercover' && s.role === 'undercover')
            || (g.winner === 'civilian' && s.role !== 'undercover')
          ),
        );
        const canVoteClick = isHumanVoting && s.alive && validVoteTargetSet.has(s.seatId);

        const card = document.createElement('div');
        card.className = `game-seat-card persona-${pKey}`
          + `${isCurrentSpeaker ? ' is-active' : ''}`
          + `${isPkCandidate ? ' is-pk-candidate' : ''}`
          + `${isVoiceSpeaking ? ' is-speaking' : ''}`
          + `${isThinking ? ' is-thinking' : ''}`
          + `${!s.alive ? ' is-eliminated' : ''}`
          + `${isWinner ? ' is-winner' : ''}`
          + `${canVoteClick ? ' is-clickable' : ''}`
          + `${gr.selectedVoteTargetId === s.seatId ? ' is-selected' : ''}`;
        if (canVoteClick) {
          card.addEventListener('click', () => {
            gr.selectedVoteTargetId = s.seatId;
            renderGameRoom();
          });
        }

        const seatTooltip = formatGameSeatTooltip(s);
        if (seatTooltip) card.title = seatTooltip;

        const top = document.createElement('div');
        top.className = 'game-seat-top';

        const avatarWrap = document.createElement('div');
        avatarWrap.className = `game-avatar-wrap${isVoiceMode ? ' is-stage-avatar' : ' is-compact-avatar'}`;
        if (isVoiceSpeaking) {
          const ring = document.createElement('span');
          ring.className = 'game-avatar-ring';
          avatarWrap.appendChild(ring);
        }
        avatarWrap.appendChild(createGamePersonaAvatarSvg(pKey));
        const seatNum = document.createElement('span');
        seatNum.className = 'game-seat-num-badge';
        seatNum.textContent = String(s.seatNumber);
        avatarWrap.appendChild(seatNum);

        const info = document.createElement('div');
        info.className = 'game-seat-info';
        const headLine = document.createElement('div');
        headLine.className = 'game-seat-head-line';
        const name = document.createElement('div');
        name.className = 'game-seat-name';
        name.textContent = formatGameAdapterLabel(s);
        headLine.appendChild(name);
        if (s.persona && s.kind !== 'human') {
          const pTag = document.createElement('span');
          pTag.className = 'game-seat-persona-tag';
          pTag.textContent = s.persona;
          headLine.appendChild(pTag);
        }
        const modelLine = document.createElement('div');
        modelLine.className = `game-seat-model${formatGameSeatModel(s) ? '' : ' is-muted'}`;
        modelLine.textContent = formatGameSeatSubtitle(s);
        info.appendChild(headLine);
        info.appendChild(modelLine);

        top.appendChild(avatarWrap);
        top.appendChild(info);
        card.appendChild(top);

        const badges = document.createElement('div');
        badges.className = 'game-seat-badges';
        if (!s.alive) {
          const stamp = document.createElement('span');
          stamp.className = 'game-eliminated-stamp';
          stamp.textContent = s.eliminatedRound ? `已出局 · R${s.eliminatedRound}` : '已出局';
          badges.appendChild(stamp);
        }
        if (isVoiceSpeaking) {
          const spBadge = document.createElement('span');
          spBadge.className = 'game-pill is-speaking-pill';
          spBadge.appendChild(createGameWaveBars());
          const spTxt = document.createElement('span');
          spTxt.textContent = '发言中';
          spBadge.appendChild(spTxt);
          badges.appendChild(spBadge);
        } else if (isThinking) {
          const thBadge = document.createElement('span');
          thBadge.className = 'game-pill is-thinking-pill';
          const thTxt = document.createElement('span');
          thTxt.textContent = '思考中';
          thBadge.appendChild(thTxt);
          thBadge.appendChild(createGameThinkingDots());
          badges.appendChild(thBadge);
        } else if (s.alive && isCurrentSpeaker) {
          const b = document.createElement('span');
          b.className = 'game-pill is-live';
          b.textContent = g.phase === 'pk_speaking' ? 'PK 辩解中' : '轮到发言';
          badges.appendChild(b);
        }
        if (s.alive && isPkCandidate) {
          const pkBadge = document.createElement('span');
          pkBadge.className = 'game-pill is-pk';
          pkBadge.textContent = '⚡ PK 候选';
          badges.appendChild(pkBadge);
        }

        if (s.alive && s.hasVotedThisRound && (g.phase === 'voting' || g.phase === 'pk_voting')) {
          const vBadge = document.createElement('span');
          vBadge.className = 'game-pill is-voted';
          vBadge.textContent = '✓ 已投票';
          badges.appendChild(vBadge);
        }
        if (isWinner) {
          const wBadge = document.createElement('span');
          wBadge.className = 'game-pill is-winner-pill';
          wBadge.textContent = '🏆 胜方';
          badges.appendChild(wBadge);
        }
        if (s.role) {
          const r = document.createElement('span');
          r.className = `game-pill${s.role === 'undercover' ? ' is-spy' : ' is-win'}`;
          r.textContent = `${s.role === 'undercover' ? '卧底' : '平民'} · ${s.word || ''}`;
          badges.appendChild(r);
        }
        if (g.playMode === 'spectate' && !isFinished && s.alive && s.kind === 'ai') {
          const takeBtn = document.createElement('button');
          takeBtn.type = 'button';
          takeBtn.className = 'game-seat-takeover-btn';
          takeBtn.textContent = '🙋 接管';
          takeBtn.title = `切为人类，接管 #${s.seatNumber} 席位继续本局`;
          takeBtn.disabled = gr.stepping;
          takeBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            submitGameAction({ type: 'take_over_seat', seatId: s.seatId });
          });
          badges.appendChild(takeBtn);
        }
        if (badges.childNodes.length > 0) card.appendChild(badges);
        grid.appendChild(card);
      }
      shell.appendChild(grid);

      if (g.playMode === 'spectate' && !isFinished) {
        const guessBar = document.createElement('div');
        guessBar.className = 'game-guess-bar';
        const guessedSeat = g.spectatorGuess ? seatById.get(g.spectatorGuess.targetSeatId) : null;
        const guessedLabel = guessedSeat
          ? formatGameSeatPrimaryName(guessedSeat, { includeSeatNumber: true })
          : (g.spectatorGuess ? (g.spectatorGuess.targetSeatLabel || g.spectatorGuess.targetSeatId) : '');
        const lbl = document.createElement('span');
        lbl.textContent = g.spectatorGuess
          ? `我的竞猜（仅自己可见，AI 不可见）：已押 ${guessedLabel}`
          : '我来猜：在翻牌前点一个你怀疑是卧底的席位（AI 不可见）';
        const chips = document.createElement('div');
        chips.className = 'game-guess-chips';
        for (const s of g.seats) {
          if (!s.alive) continue;
          const c = document.createElement('button');
          c.type = 'button';
          c.className = `game-chip-btn${g.spectatorGuess && g.spectatorGuess.targetSeatId === s.seatId ? ' active' : ''}`;
          c.textContent = formatGameSeatPrimaryName(s, { includeSeatNumber: true });
          const tip = formatGameSeatTooltip(s);
          if (tip) c.title = tip;
          c.addEventListener('click', () => submitGameAction({ type: 'guess', targetSeatId: s.seatId }));
          chips.appendChild(c);
        }
        guessBar.appendChild(lbl);
        guessBar.appendChild(chips);
        shell.appendChild(guessBar);
      }

      if (!isFinished) {
        if ((g.phase === 'speaking' || g.phase === 'pk_speaking') && g.isHumanTurn) {
          const isPkSpeak = g.phase === 'pk_speaking';
          const footer = document.createElement('div');
          footer.className = 'game-action-footer';
          const tip = document.createElement('div');
          tip.className = 'game-setup-label';
          tip.textContent = isPkSpeak
            ? '⚡ 平票 PK 辩解：请用全新的差异化线索拉票自证（严禁复读之前发言或泄词）'
            : '轮到你发言：用 1~2 句话从全新角度描述你的词语（不要复读已有发言，也不要说出原词）';
          const input = document.createElement('textarea');
          input.className = 'game-speech-input';
          input.rows = 2;
          input.maxLength = 120;
          input.placeholder = isPkSpeak ? '给出一个全新维度的线索或反驳另一位候选人…' : '例如：夏天很常见，甜甜的…';
          const row = document.createElement('div');
          row.className = 'game-action-row';
          const sendBtn = document.createElement('button');
          sendBtn.type = 'button';
          sendBtn.className = 'btn-primary';
          sendBtn.textContent = gr.stepping ? '提交中…' : (isPkSpeak ? '提交 PK 辩解' : '提交发言');
          sendBtn.disabled = gr.stepping;
          sendBtn.addEventListener('click', () => {
            const txt = input.value.trim();
            if (!txt) return;
            submitGameAction({ type: 'speak', text: txt });
          });
          row.appendChild(sendBtn);
          footer.appendChild(tip);
          footer.appendChild(input);
          footer.appendChild(row);
          shell.appendChild(footer);
        } else if (isHumanVoting) {
          const isPkVote = g.phase === 'pk_voting';
          const footer = document.createElement('div');
          footer.className = 'game-action-footer';
          const tip = document.createElement('div');
          tip.className = 'game-setup-label';
          const validSelected = gr.selectedVoteTargetId && validVoteTargetSet.has(gr.selectedVoteTargetId)
            ? gr.selectedVoteTargetId
            : '';
          if (gr.selectedVoteTargetId && !validSelected) {
            gr.selectedVoteTargetId = '';
          }
          const selectedSeat = validSelected ? seatById.get(validSelected) : null;
          const selectedName = selectedSeat
            ? formatGameSeatPrimaryName(selectedSeat, { includeSeatNumber: true })
            : validSelected;
          tip.textContent = validSelected
            ? `已选择投给 ${selectedName}，点击下方确认${isPkVote ? ' PK ' : ''}投票`
            : (isPkVote
              ? '⚡ 平票 PK 重投：请从下方或上方标注「⚡ PK 候选」的平票玩家中选 1 位投出'
              : '轮到你投票：请点击上方任意存活玩家卡片选择你怀疑的卧底');
          const row = document.createElement('div');
          row.className = 'game-action-row';
          if (isPkVote && Array.isArray(g.validVoteTargets) && g.validVoteTargets.length > 0) {
            const pkChips = document.createElement('div');
            pkChips.className = 'game-guess-chips';
            for (const t of g.validVoteTargets) {
              const tSeat = seatById.get(t.seatId);
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = `game-chip-btn${gr.selectedVoteTargetId === t.seatId ? ' active' : ''}`;
              btn.textContent = tSeat ? formatGameSeatPrimaryName(tSeat, { includeSeatNumber: true }) : t.label;
              btn.addEventListener('click', () => {
                gr.selectedVoteTargetId = t.seatId;
                renderGameRoom();
              });
              pkChips.appendChild(btn);
            }
            footer.appendChild(tip);
            footer.appendChild(pkChips);
          } else {
            footer.appendChild(tip);
          }
          const voteBtn = document.createElement('button');
          voteBtn.type = 'button';
          voteBtn.className = 'btn-primary';
          voteBtn.textContent = gr.stepping ? '投票中…' : (isPkVote ? '确认 PK 投票' : '确认投票');
          voteBtn.disabled = gr.stepping || !gr.selectedVoteTargetId;
          voteBtn.addEventListener('click', () => {
            submitGameAction({ type: 'vote', targetSeatId: gr.selectedVoteTargetId });
          });
          row.appendChild(voteBtn);
          footer.appendChild(row);
          shell.appendChild(footer);
        } else if (g.phase === 'reveal_vote') {
          const lastRound = g.roundResults && g.roundResults[g.roundResults.length - 1];
          const footer = document.createElement('div');
          footer.className = 'game-action-footer';
          const tip = document.createElement('div');
          tip.className = 'game-setup-label';
          tip.textContent = lastRound ? lastRound.summary : '本轮投票已结束';
          const row = document.createElement('div');
          row.className = 'game-action-row';
          const nextBtn = document.createElement('button');
          nextBtn.type = 'button';
          nextBtn.className = 'btn-primary';
          nextBtn.textContent = '进入下一轮';
          nextBtn.disabled = gr.stepping;
          nextBtn.addEventListener('click', () => submitGameAction({ type: 'next_round' }));
          row.appendChild(nextBtn);
          footer.appendChild(tip);
          footer.appendChild(row);
          shell.appendChild(footer);
        } else if (g.playMode === 'play') {
          const waitBar = document.createElement('div');
          waitBar.className = 'game-round-banner';
          waitBar.textContent = gr.stepping ? '⏳ 正在等待 AI 玩家行动…' : '正在轮转到下一位 AI 玩家…';
          shell.appendChild(waitBar);
        }
      }

      // Speech timeline: collapsible drawer in Voice Mode, always-open full timeline in Text Mode
      const feedCard = document.createElement('div');
      feedCard.className = `game-card${isVoiceMode ? ' game-drawer-card' : ' game-timeline-card'}`;
      const showFeedBody = !isVoiceMode || Boolean(gr.voiceLogExpanded);

      if (isVoiceMode) {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'game-drawer-toggle';
        toggleBtn.setAttribute('aria-expanded', String(showFeedBody));
        const leftLbl = document.createElement('span');
        leftLbl.className = 'game-card-title';
        leftLbl.textContent = `💬 全部发言记录（${g.speeches.length}）`;
        const rightChev = document.createElement('span');
        rightChev.className = 'game-drawer-chev';
        rightChev.textContent = showFeedBody ? '收起 ▴' : '展开 ▾';
        toggleBtn.appendChild(leftLbl);
        toggleBtn.appendChild(rightChev);
        toggleBtn.addEventListener('click', () => {
          gr.voiceLogExpanded = !gr.voiceLogExpanded;
          renderGameRoom();
        });
        feedCard.appendChild(toggleBtn);
      } else {
        const feedHead = document.createElement('div');
        feedHead.className = 'game-card-head';
        const feedTitle = document.createElement('h3');
        feedTitle.className = 'game-card-title';
        feedTitle.textContent = `桌上发言记录（${g.speeches.length}）`;
        const muteNote = document.createElement('span');
        muteNote.className = 'game-card-sub';
        muteNote.textContent = '文字模式默认静音 · 点右侧 🔊 可单条点听';
        feedHead.appendChild(feedTitle);
        feedHead.appendChild(muteNote);
        feedCard.appendChild(feedHead);
      }

      if (showFeedBody) {
        const feed = document.createElement('div');
        feed.className = 'game-feed';
        if (g.speeches.length === 0) {
          const p = document.createElement('p');
          p.className = 'game-card-sub';
          p.textContent = g.playMode === 'spectate'
            ? '点击上方「▶ 自动播放」或「⏭ 单步推进」开始观看 AI 竞赛。'
            : '对局刚开始，等待首位玩家发言…';
          feed.appendChild(p);
        } else {
          for (const sp of g.speeches) {
            const spSeat = seatById.get(sp.seatId) || null;
            const spPersonaKey = spSeat
              ? resolveGamePersonaKey(spSeat)
              : resolveGamePersonaKey({ seatNumber: sp.seatNumber });
            const isThisPlaying = Boolean(gr.ttsPlaying && gr.ttsSpeakingKey === `sp:${sp.id}`);

            const item = document.createElement('div');
            item.className = `game-speech-item persona-${spPersonaKey}${isThisPlaying ? ' is-speaking' : ''}`;
            const sh = document.createElement('div');
            sh.className = 'game-speech-head';

            const authorWrap = document.createElement('span');
            authorWrap.className = 'game-speech-author-wrap';
            const miniAva = document.createElement('span');
            miniAva.className = 'game-avatar-wrap is-mini-avatar';
            miniAva.appendChild(createGamePersonaAvatarSvg(spPersonaKey));
            const author = document.createElement('span');
            author.className = 'game-speech-author';
            author.textContent = spSeat
              ? formatGameSeatPrimaryName(spSeat, { includeSeatNumber: true })
              : (sp.seatLabel || `${sp.seatNumber}号`);
            const spTip = spSeat ? formatGameSeatTooltip(spSeat) : '';
            if (spTip) author.title = spTip;
            authorWrap.appendChild(miniAva);
            authorWrap.appendChild(author);

            const meta = document.createElement('span');
            meta.textContent = `第 ${sp.round} 轮${sp.isPk ? ' · 平票 PK' : ''}${sp.source === 'rule-bot' || sp.source === 'rule_bot' ? ' · 规则替补' : ''}`;
            const replayBtn = document.createElement('button');
            replayBtn.type = 'button';
            replayBtn.className = `game-speech-play-btn${isThisPlaying ? ' is-playing' : ''}`;
            replayBtn.title = '朗读这段发言';
            replayBtn.textContent = isThisPlaying ? '🔊 播报中' : '🔊';
            replayBtn.addEventListener('click', () => replayGameSpeechTts(g.gameId, sp));
            sh.appendChild(authorWrap);
            const metaWrap = document.createElement('span');
            metaWrap.className = 'game-speech-meta-wrap';
            metaWrap.appendChild(meta);
            metaWrap.appendChild(replayBtn);
            sh.appendChild(metaWrap);
            const body = document.createElement('div');
            body.className = 'game-speech-text';
            body.textContent = sp.text;
            item.appendChild(sh);
            item.appendChild(body);
            if (sp.thought) {
              const th = document.createElement('div');
              th.className = 'game-thought';
              th.textContent = `内心独白：${sp.thought}`;
              item.appendChild(th);
            }
            feed.appendChild(item);
          }
        }
        for (const rr of (g.roundResults || [])) {
          const b = document.createElement('div');
          b.className = 'game-round-banner';
          b.textContent = `第 ${rr.round} 轮唱票：${rr.summary}`;
          feed.appendChild(b);
        }
        feedCard.appendChild(feed);
      }
      shell.appendChild(feedCard);

      if (isFinished && Array.isArray(g.replayBySeat)) {
        const repCard = document.createElement('div');
        repCard.className = 'game-card';
        const rh = document.createElement('div');
        rh.className = 'game-card-head';
        const rt = document.createElement('h3');
        rt.className = 'game-card-title';
        rt.textContent = '终局并排复盘（底牌 × 原话）';
        const replayActions = document.createElement('div');
        replayActions.className = 'game-replay-actions';
        const rematchBtn = document.createElement('button');
        rematchBtn.type = 'button';
        rematchBtn.className = 'btn-primary';
        rematchBtn.textContent = '原阵容换词再来一局';
        rematchBtn.addEventListener('click', () => createAndOpenGame({ rematchFromGameId: g.gameId }));
        const customNewBtn = document.createElement('button');
        customNewBtn.type = 'button';
        customNewBtn.className = 'btn-secondary';
        customNewBtn.textContent = '✏️ 自定义词开新局';
        customNewBtn.addEventListener('click', () => {
          gr.setupPlayMode = 'spectate';
          gr.setupWordMode = 'custom';
          gr.setupCivilianWord = '';
          gr.setupUndercoverWord = '';
          gr.error = '';
          gr.failedTurn = null;
          openGameRoomLobby();
        });
        replayActions.appendChild(rematchBtn);
        replayActions.appendChild(customNewBtn);
        rh.appendChild(rt);
        rh.appendChild(replayActions);
        repCard.appendChild(rh);

        if (g.guessResult) {
          const gb = document.createElement('div');
          gb.className = 'game-round-banner';
          gb.textContent = g.guessResult.correct
            ? `🎉 你的观众竞猜猜中了！卧底正是 ${g.guessResult.actualUndercoverLabel || g.guessResult.targetSeatId}`
            : `😄 你的观众竞猜押了 ${g.guessResult.targetSeatLabel || g.guessResult.targetSeatId}，实际卧底是 ${g.guessResult.actualUndercoverLabel || g.guessResult.actualUndercoverSeatId}`;
          repCard.appendChild(gb);
        }

        const rGrid = document.createElement('div');
        rGrid.className = 'game-replay-grid';
        for (const rs of g.replayBySeat) {
          const rpKey = resolveGamePersonaKey(rs);
          const rc = document.createElement('div');
          rc.className = `game-replay-seat persona-${rpKey}`;
          const rTip = formatGameSeatTooltip(rs);
          if (rTip) rc.title = rTip;
          const rHead = document.createElement('div');
          rHead.className = 'game-speech-head';
          const rNameWrap = document.createElement('span');
          rNameWrap.className = 'game-speech-author-wrap';
          const rAva = document.createElement('span');
          rAva.className = 'game-avatar-wrap is-mini-avatar';
          rAva.appendChild(createGamePersonaAvatarSvg(rpKey));
          const rName = document.createElement('span');
          rName.className = 'game-speech-author';
          rName.textContent = formatGameSeatPrimaryName(rs, { includeSeatNumber: true });
          rNameWrap.appendChild(rAva);
          rNameWrap.appendChild(rName);
          const rPill = document.createElement('span');
          rPill.className = `game-pill${rs.role === 'undercover' ? ' is-spy' : ' is-win'}`;
          rPill.textContent = `${rs.role === 'undercover' ? '卧底' : '平民'}「${rs.word}」`;
          rHead.appendChild(rNameWrap);
          rHead.appendChild(rPill);
          rc.appendChild(rHead);
          for (const sp of rs.speeches) {
            const line = document.createElement('div');
            line.className = 'game-card-sub';
            line.textContent = `R${sp.round}：${sp.text}`;
            rc.appendChild(line);
          }
          rGrid.appendChild(rc);
        }
        repCard.appendChild(rGrid);
        shell.appendChild(repCard);
      }
    }

    Object.assign(this, {
      bindEvents,
      queueGameViewRefresh,
      clearGameAutoPlayTimer,
      pauseGameAutoPlay,
      stopGameTts,
      ensureGameAudioEl,
      setGameExperienceMode,
      seedGameTtsHistory,
      enqueueGameTtsForDiff,
      speakFallbackBrowserTts,
      playSingleGameTtsItem,
      drainGameTtsQueue,
      replayGameSpeechTts,
      enterGameRoomChrome,
      exitGameRoomView,
      openGameRoomLobby,
      loadGameRoomList,
      deleteGameMatch,
      clearFinishedGameMatches,
      openGameMatch,
      fetchGameById,
      createAndOpenGame,
      submitGameAction,
      acceptSandboxGame,
      submitSandboxAction,
      triggerGameAiStep,
      scheduleGameAutoPlay,
      renderGameRoom,
      submitWerewolfHumanAction,
      renderGameLobbyInto,
      renderGameMatchInto,
    });
  }

  GameRoomController.createInitialState = createInitialState;
  root.GameRoomController = GameRoomController;
})(typeof globalThis !== 'undefined' ? globalThis : window);
