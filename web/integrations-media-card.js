(function (root) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SAFE_HTTP_URL_RE = /^https?:\/\/[^\s"'<>`]+$/i;
  const CONTROL_FEEDBACK = {
    pause: '已暂停播放',
    stop: '已停止播放',
    next: '已切换下一首',
    previous: '已切换上一首',
  };

  const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

  function isSafeHttpUrl(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!SAFE_HTTP_URL_RE.test(trimmed)) return false;
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function makeEl(doc, tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function makeSvg(doc, paths, className) {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    for (const [k, v] of [
      ['width', '16'], ['height', '16'], ['viewBox', '0 0 24 24'],
      ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.9'],
      ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true'],
    ]) {
      svg.setAttribute(k, v);
    }
    if (className) svg.setAttribute('class', className);
    for (const d of paths) {
      const p = doc.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function normalizePlayers(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (!isPlainObject(item)) continue;
      const playerId = String(item.playerId || '').trim();
      if (!playerId) continue;
      out.push({
        playerId,
        name: String(item.name || playerId).trim(),
        state: String(item.state || '').trim(),
        available: item.available !== false,
        volume: typeof item.volume === 'number' ? item.volume : null,
      });
    }
    return out;
  }

  function createMusicAssistantState() {
    return {
      configured: false,
      enabled: false,
      baseUrl: '',
      unsupported: false,
      players: [],
      selectedPlayerId: '',
      query: '',
      lastTrack: '',
      lastPlayerName: '',
      busy: false,
    };
  }

  function applyDiagnostics(state, diagnostics) {
    const ma = diagnostics?.musicAssistant;
    if (!isPlainObject(ma)) return;
    state.configured = Boolean(ma.configured);
    state.enabled = ma.enabled === undefined ? Boolean(ma.configured) : Boolean(ma.enabled);
    if (ma.baseUrl !== undefined) state.baseUrl = String(ma.baseUrl || '').trim();
  }

  function reconcileSelectedPlayer(state) {
    if (state.players.length === 0) {
      state.selectedPlayerId = '';
      return;
    }
    if (state.selectedPlayerId && state.players.some((p) => p.playerId === state.selectedPlayerId)) {
      return;
    }
    const firstAvailable = state.players.find((p) => p.available);
    state.selectedPlayerId = (firstAvailable || state.players[0]).playerId;
  }

  function createMusicAssistantController(opts = {}) {
    const {
      doc,
      sendConnectorRpc,
      setFeedback,
      render,
      getTargetDevice,
      isRpcUnsupported,
      isLoading,
      onStatusChange,
    } = opts;
    const state = createMusicAssistantState();

    async function refresh(signal) {
      const eagerPlayers = state.configured && state.enabled;
      const applyPlayers = (playersRes) => {
        if (!signal?.aborted && playersRes?.ok && Array.isArray(playersRes.players)) {
          state.players = normalizePlayers(playersRes.players);
          reconcileSelectedPlayer(state);
          if (typeof onStatusChange === 'function') onStatusChange();
          if (typeof render === 'function') render();
        }
      };
      const playersTask = eagerPlayers
        ? sendConnectorRpc('music_assistant_players', {}, signal).then((r) => { applyPlayers(r); return r; })
        : null;
      const statusRes = await sendConnectorRpc('music_assistant_status', {}, signal);
      if (signal?.aborted) return;
      if (statusRes.unsupported) {
        state.unsupported = true;
        state.players = [];
        state.selectedPlayerId = '';
        if (typeof onStatusChange === 'function') onStatusChange();
        return;
      }
      state.unsupported = false;
      if (!statusRes.ok) {
        if (playersTask) await playersTask;
        if (typeof onStatusChange === 'function') onStatusChange();
        return;
      }
      state.configured = Boolean(statusRes.configured);
      state.enabled = statusRes.enabled === undefined ? Boolean(statusRes.configured) : Boolean(statusRes.enabled);
      state.baseUrl = String(statusRes.baseUrl || '').trim();

      if (state.configured && state.enabled) {
        if (playersTask) await playersTask;
        else applyPlayers(await sendConnectorRpc('music_assistant_players', {}, signal));
      } else {
        state.players = [];
        state.selectedPlayerId = '';
      }
      if (typeof onStatusChange === 'function') onStatusChange();
    }

    async function play(query, playerId) {
      if (state.busy) return;
      const trimmed = typeof query === 'string' ? query.trim() : '';
      if (!trimmed) {
        setFeedback('error', '请先输入想搜索的歌曲、播客或电台');
        render();
        return;
      }
      const targetPlayerId = playerId !== undefined ? String(playerId || '').trim() : state.selectedPlayerId;
      const payload = targetPlayerId ? { query: trimmed, playerId: targetPlayerId } : { query: trimmed };
      state.busy = true;
      render();
      const res = await sendConnectorRpc('music_assistant_play', payload);
      state.busy = false;
      if (res.ok) {
        state.query = '';
        state.lastTrack = String(res.trackName || trimmed).trim();
        state.lastPlayerName = String(res.playerName || '').trim();
        if (res.playerId) state.selectedPlayerId = String(res.playerId).trim();
        const suffix = state.lastPlayerName ? `（${state.lastPlayerName}）` : '';
        setFeedback('ok', `已聚合播放：${state.lastTrack}${suffix}`);
      } else {
        setFeedback('error', `聚合播放失败：${res.error || '未知错误'}`);
      }
      render();
    }

    async function control(action, playerId) {
      if (state.busy) return;
      const targetPlayerId = playerId !== undefined ? String(playerId || '').trim() : state.selectedPlayerId;
      if (!targetPlayerId) {
        setFeedback('error', '请先选择一个播放端');
        render();
        return;
      }
      state.busy = true;
      render();
      const res = await sendConnectorRpc('music_assistant_control', { playerId: targetPlayerId, action });
      state.busy = false;
      if (res.ok) {
        setFeedback('ok', CONTROL_FEEDBACK[action] || '控制指令已发送');
      } else {
        setFeedback('error', `播放控制失败：${res.error || '未知错误'}`);
      }
      render();
    }

    function renderHint() {
      const hint = makeEl(doc, 'p', 'integration-ma-hint');
      if (isSafeHttpUrl(state.baseUrl)) {
        const cleanUrl = state.baseUrl.trim();
        hint.appendChild(doc.createTextNode ? doc.createTextNode('可打开局域网 ') : makeEl(doc, 'span', '', '可打开局域网 '));
        const link = makeEl(doc, 'a', 'integration-ma-link', cleanUrl);
        link.href = cleanUrl;
        link.setAttribute('href', cleanUrl);
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
        hint.appendChild(link);
        hint.appendChild(doc.createTextNode ? doc.createTextNode(' 管理 Spotify / 播客 / 电台 / 播放端') : makeEl(doc, 'span', '', ' 管理 Spotify / 播客 / 电台 / 播放端'));
      } else {
        hint.textContent = '可打开局域网 :8095 管理 Spotify / 播客 / 电台 / 播放端';
      }
      return hint;
    }

    function renderCard() {
      const targetDevice = typeof getTargetDevice === 'function' ? getTargetDevice() : null;
      const rpcUnsupported = Boolean(typeof isRpcUnsupported === 'function' && isRpcUnsupported());
      const loading = Boolean(typeof isLoading === 'function' && isLoading());

      const card = makeEl(doc, 'section', 'integration-card');
      card.setAttribute('data-connector', 'music-assistant');

      const head = makeEl(doc, 'div', 'integration-card-head');
      const titleGroup = makeEl(doc, 'div', 'integration-card-title-group');
      titleGroup.append(
        makeSvg(doc, ['M2 16.1A5 5 0 0 1 5.9 20', 'M2 12.05A9 9 0 0 1 9.95 20', 'M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6', 'M2 20h.01'], 'integration-card-icon'),
        makeEl(doc, 'h3', 'integration-card-title', 'Music Assistant（统一媒体聚合中枢）'),
      );

      const meta = makeEl(doc, 'div', 'integration-card-meta');
      let badgeText = '离线';
      let badgeCls = 'is-offline';
      if (targetDevice?.online) {
        if (rpcUnsupported || state.unsupported) {
          badgeText = '未配置';
          badgeCls = '';
        } else if (state.configured && state.enabled) {
          badgeText = '已连接';
          badgeCls = 'is-online';
        } else if (state.configured) {
          badgeText = '未启用';
          badgeCls = 'is-attention';
        } else {
          badgeText = '未配置';
          badgeCls = '';
        }
      }
      meta.appendChild(makeEl(doc, 'span', `integration-badge ${badgeCls}`.trim(), badgeText));
      if (targetDevice?.online && !rpcUnsupported && !state.unsupported && state.configured && state.enabled && state.players.length > 0) {
        meta.appendChild(makeEl(doc, 'span', 'integration-badge', `${state.players.length} 个播放端`));
      }
      head.append(titleGroup, meta);
      card.appendChild(head);

      if (!targetDevice?.online) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '暂无在线家庭网关设备，无法连接 Music Assistant。'));
        return card;
      }
      if (rpcUnsupported || state.unsupported) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '当前网关版本暂不支持 Music Assistant 媒体聚合接口，升级网关后即可使用。'));
        return card;
      }

      card.appendChild(renderHint());

      if (!state.configured || !state.enabled) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '尚未配置或启用 Music Assistant，配置完成后即可跨平台聚合点播并投放至全屋播放端。'));
        return card;
      }

      const playerRow = makeEl(doc, 'div', 'integration-ma-player-row');
      playerRow.appendChild(makeEl(doc, 'label', 'integration-ma-label', '目标播放端'));
      const select = makeEl(doc, 'select', 'integration-select');
      select.setAttribute('aria-label', '选择 Music Assistant 播放端');
      if (state.players.length === 0) {
        const emptyOpt = makeEl(doc, 'option', '', loading ? '正在发现播放端…' : '暂未发现可用播放端');
        emptyOpt.value = '';
        select.appendChild(emptyOpt);
        select.disabled = true;
      } else {
        for (const player of state.players) {
          const suffix = player.available ? '' : '（离线）';
          const opt = makeEl(doc, 'option', '', `${player.name}${suffix}`);
          opt.value = player.playerId;
          opt.selected = player.playerId === state.selectedPlayerId;
          select.appendChild(opt);
        }
        select.value = state.selectedPlayerId;
        select.disabled = state.busy;
        select.addEventListener('change', () => {
          state.selectedPlayerId = select.value;
        });
      }
      playerRow.appendChild(select);
      card.appendChild(playerRow);

      if (state.lastTrack) {
        const trackRow = makeEl(doc, 'div', 'integration-track-row');
        const label = `最近投放：${state.lastTrack}${state.lastPlayerName ? ` · ${state.lastPlayerName}` : ''}`;
        trackRow.appendChild(makeEl(doc, 'span', 'integration-track-text', label));
        card.appendChild(trackRow);
      }

      const form = makeEl(doc, 'form', 'integration-music-form');
      const input = makeEl(doc, 'input', 'integration-music-input');
      input.type = 'search';
      input.placeholder = '搜索 Spotify / 播客 / 电台 / 歌曲…';
      input.value = state.query;
      input.setAttribute('aria-label', '搜索 Music Assistant 媒体');
      input.addEventListener('input', () => { state.query = input.value; });
      const playBtn = makeEl(doc, 'button', 'integration-btn is-primary', '聚合播放');
      playBtn.type = 'submit';
      playBtn.disabled = state.busy;
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        void play(input.value, state.selectedPlayerId);
      });
      form.append(input, playBtn);
      card.appendChild(form);

      const transport = makeEl(doc, 'div', 'integration-transport-row');
      const controls = [
        { label: '暂停', action: 'pause' },
        { label: '下一首', action: 'next' },
        { label: '停止', action: 'stop' },
      ];
      for (const item of controls) {
        const btn = makeEl(doc, 'button', 'integration-btn', item.label);
        btn.type = 'button';
        btn.disabled = state.busy || !state.selectedPlayerId;
        btn.addEventListener('click', () => { void control(item.action, state.selectedPlayerId); });
        transport.appendChild(btn);
      }
      card.appendChild(transport);
      return card;
    }

    return {
      state,
      applyDiagnostics: (diagnostics) => applyDiagnostics(state, diagnostics),
      refresh,
      play,
      control,
      renderCard,
    };
  }

  function renderNeteaseMusicBox({ doc, musicState, onRunAction }) {
    const musicBox = makeEl(doc, 'div', 'integration-music-box');
    const trackRow = makeEl(doc, 'div', 'integration-track-row');
    const isPlaying = musicState.state === 'playing';
    const trackLabel = musicState.track
      ? `${isPlaying ? '正在播放' : '当前曲目'}：${musicState.track}`
      : '当前未播放音乐';
    trackRow.append(
      makeEl(doc, 'span', 'integration-track-text', trackLabel),
      makeEl(doc, 'span', `integration-state-pill${isPlaying ? ' is-on' : ''}`, isPlaying ? '播放中' : (musicState.state === 'paused' ? '已暂停' : '空闲')),
    );
    musicBox.appendChild(trackRow);

    const form = makeEl(doc, 'form', 'integration-music-form');
    const input = makeEl(doc, 'input', 'integration-music-input');
    input.type = 'search';
    input.placeholder = '输入歌名或歌手…';
    input.value = musicState.query;
    input.setAttribute('aria-label', '搜索歌曲');
    input.addEventListener('input', () => { musicState.query = input.value; });
    const playBtn = makeEl(doc, 'button', 'integration-btn is-primary', '点歌');
    playBtn.type = 'submit';
    playBtn.disabled = musicState.busy;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void onRunAction('play', input.value);
    });
    form.append(input, playBtn);
    musicBox.appendChild(form);

    const transport = makeEl(doc, 'div', 'integration-transport-row');
    const buttons = [
      { label: '上一首', action: 'prev' },
      { label: isPlaying ? '暂停' : '继续', action: isPlaying ? 'pause' : 'resume' },
      { label: '下一首', action: 'next' },
      { label: '停止', action: 'stop' },
    ];
    for (const item of buttons) {
      const btn = makeEl(doc, 'button', 'integration-btn', item.label);
      btn.type = 'button';
      btn.disabled = musicState.busy;
      btn.addEventListener('click', () => { void onRunAction(item.action); });
      transport.appendChild(btn);
    }
    musicBox.appendChild(transport);
    return musicBox;
  }

  const api = {
    makeEl,
    makeSvg,
    isSafeHttpUrl,
    createMusicAssistantState,
    applyDiagnostics,
    createMusicAssistantController,
    renderNeteaseMusicBox,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.IntegrationsMediaCard = api;
})(typeof window !== 'undefined' ? window : globalThis);
