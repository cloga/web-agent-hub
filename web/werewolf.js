/* Nine-player Werewolf UI consumes only server-projected game views. */
(() => {
  'use strict';

  const ROLES = { wolf: '狼人', villager: '村民', seer: '预言家', witch: '女巫', hunter: '猎人' };
  const PHASES = {
    night_wolf_chat: '狼人密谈', night_wolf_kill: '狼人落刀',
    night_seer: '预言家查验', night_witch: '女巫用药',
    day_announce: '天亮公告', last_words: '遗言', hunter_shoot: '猎人开枪',
    day_speech: '白天发言', day_vote: '放逐投票',
    pk_speech: '平票 PK 发言', pk_vote: 'PK 投票', finished: '终局复盘',
  };
  const ACTIONS = {
    wolf_chat: '发送密谈', wolf_kill: '确认刀人', seer_check: '确认查验',
    witch_action: '确认用药', hunter_shoot: '确认开枪', last_words: '提交遗言',
    speak: '提交发言', vote: '确认投票',
  };
  const drafts = new Map();
  const expandedLogs = new Map();
  const reviewState = new Map();

  const D = window.HubDom;
  const node = (tag, className = '', text = '') => D.node(tag, text, className);
  const button = (text, run, disabled = false, className = 'btn-secondary') =>
    D.button(text, run, { className, disabled });

  function segment(options, value, change, label, disabled = false) {
    const el = node('div', 'game-seg game-seg-wrap');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', label);
    for (const [key, text] of options) {
      const b = button(text, () => change(key), disabled,
        `game-seg-btn${key === value ? ' active' : ''}`);
      b.setAttribute('aria-pressed', String(key === value));
      el.appendChild(b);
    }
    return el;
  }

  function select(options, value, label, change) {
    const el = node('select', 'game-custom-select ww-select');
    el.setAttribute('aria-label', label);
    for (const [key, text] of options) {
      const option = node('option', '', text);
      option.value = key;
      el.appendChild(option);
    }
    el.value = value;
    el.addEventListener('change', () => change(el.value));
    return el;
  }

  function card(title, description = '') {
    const el = node('section', 'game-card ww-card');
    el.appendChild(node('h3', 'game-card-title', title));
    if (description) el.appendChild(node('p', 'game-card-sub', description));
    return el;
  }

  function setup(gr) {
    if (!gr.werewolfSetup) {
      gr.werewolfSetup = { playMode: 'spectate', lineupMode: 'random', customSeats: [] };
    }
    return gr.werewolfSetup;
  }

  function onlineAgents(gr) {
    return (gr.agents || []).filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
  }

  function fillSeats(ctx, remix = false) {
    const config = setup(ctx.gr);
    const agents = onlineAgents(ctx.gr);
    const count = config.playMode === 'play' ? 8 : 9;
    const previous = remix ? [] : config.customSeats;
    const used = new Set();
    config.customSeats = Array.from({ length: count }, (_, index) => {
      const prior = previous[index];
      const agent = agents.find((a) => a.hostId === prior?.hostId) || agents[index % agents.length];
      const models = agent ? ctx.models(agent) : [];
      const fresh = models.filter((model) => !used.has(`${agent.hostId}:${model}`));
      const choices = fresh.length ? fresh : models;
      const model = prior && models.includes(prior.model)
        ? prior.model
        : (choices[remix ? Math.floor(Math.random() * choices.length) : 0] || agent?.defaultModel || '');
      if (agent) used.add(`${agent.hostId}:${model}`);
      return {
        hostId: agent?.hostId || '', model,
        persona: prior?.persona || ctx.gr.personas?.[index % ctx.gr.personas.length]?.name || '',
      };
    });
  }

  function renderSwitcher(shell, ctx) {
    const wrap = node('nav', 'ww-game-switch');
    wrap.setAttribute('aria-label', '选择游戏');
    wrap.appendChild(segment([['undercover', '谁是卧底'], ['werewolf', '九人狼人杀']],
      ctx.gr.activeGameType, (type) => {
        ctx.gr.activeGameType = type;
        ctx.gr.error = '';
        ctx.render();
      }, '游戏类型', ctx.gr.loading));
    shell.appendChild(wrap);
  }

  function creationBody(gr) {
    const config = setup(gr);
    return {
      gameType: 'werewolf', seatCount: 9, playMode: config.playMode,
      lineupMode: config.lineupMode,
      customSeats: config.customSeats.map(({ hostId, model, persona }) => ({ hostId, model, persona })),
      ...(config.playMode === 'play' ? { humanSeatId: 'seat_1' } : {}),
    };
  }

  function renderLobby(shell, ctx) {
    const { gr } = ctx;
    const config = setup(gr);
    fillSeats(ctx);
    const agents = onlineAgents(gr);
    const header = node('div', 'game-header-bar');
    header.append(node('strong', '', '九人狼人杀'),
      button(gr.loading ? '刷新中…' : '刷新 Agent', () => ctx.refresh(), gr.loading, 'btn-ghost-sm'));
    shell.appendChild(header);
    const panel = card('固定九人局', '3 狼人 · 3 村民 · 预言家 · 女巫 · 猎人。角色由裁判分配，每席独立上下文。');
    panel.appendChild(node('p', 'game-card-sub',
      `${agents.length} 位可用在线 Agent；可在同一宿主机选用不同模型，也可混搭 Copilot / DSH。`));
    panel.appendChild(segment([['spectate', '全 AI 观战'], ['play', '我来玩 · 1 人 + 8 AI']],
      config.playMode, (value) => {
        config.playMode = value;
        fillSeats(ctx);
        ctx.render();
      }, '参局模式', gr.loading));
    const warning = node('p', 'ww-locked-note', config.playMode === 'play'
      ? '参局后视角锁定：只看自己的身份与获准私聊；不可接管、转观战或切上帝视角，出局后也不例外。'
      : '观战不占席位，开局后不可接管玩家。仅在服务端允许时可切换盲看 / 上帝视角。');
    panel.appendChild(warning);
    const tools = node('div', 'ww-tools');
    tools.appendChild(segment([['random', '自动混搭'], ['custom', '自选阵容']],
      config.lineupMode, (value) => {
        config.lineupMode = value;
        fillSeats(ctx, value === 'random');
        ctx.render();
      }, '阵容模式', gr.loading));
    tools.appendChild(button('自动填满九席', () => {
      config.lineupMode = 'custom';
      fillSeats(ctx, true);
      ctx.render();
    }, gr.loading || !agents.length, 'btn-ghost-sm'));
    panel.appendChild(tools);
    const lineup = node('div', 'ww-lineup');
    if (config.playMode === 'play') {
      const row = node('div', 'ww-lineup-row is-human-seat');
      row.append(node('strong', '', '#1 你'), node('span', 'game-card-sub', '身份随机 · 亲自发言、投票与夜间行动'));
      lineup.appendChild(row);
    }
    config.customSeats.forEach((seat, index) => {
      const number = index + (config.playMode === 'play' ? 2 : 1);
      const row = node('div', 'ww-lineup-row');
      row.appendChild(node('strong', '', `#${number} AI`));
      const host = select(agents.length
        ? agents.map((a) => [a.hostId, `${ctx.adapterLabel(a)} · ${a.displayName || a.hostId}`])
        : [['', '暂无在线 Agent']], seat.hostId, `第 ${number} 席 Agent`, (value) => {
        seat.hostId = value;
        seat.model = '';
        config.lineupMode = 'custom';
        ctx.render();
      });
      const agent = agents.find((a) => a.hostId === seat.hostId);
      const models = agent ? ctx.models(agent) : [];
      const model = select(models.length ? models.map((m) => [m, m])
        : [[agent?.defaultModel || '', agent?.defaultModel || '宿主机默认模型']],
      seat.model, `第 ${number} 席模型`, (value) => {
        seat.model = value;
        config.lineupMode = 'custom';
        ctx.render();
      });
      host.disabled = model.disabled = gr.loading || !agents.length;
      row.append(host, model);
      const personas = gr.personas || [];
      if (personas.length) {
        const persona = select(personas.map((p) => [p.name, p.name]), seat.persona,
          `第 ${number} 席人设`, (value) => {
            seat.persona = value;
            config.lineupMode = 'custom';
            ctx.render();
          });
        persona.disabled = gr.loading;
        row.appendChild(persona);
      }
      lineup.appendChild(row);
    });
    panel.appendChild(lineup);
    panel.appendChild(node('p', 'game-card-sub',
      '女巫不可自救，同夜不可双药；毒死猎人不可开枪。首夜与放逐可留遗言；仅一轮 PK，再平票则平安日。屠尽狼人、神职或村民决定胜负。'));
    panel.appendChild(button(gr.loading ? '发牌中…' : agents.length ? '开始九人局' : '请先连接在线 Agent',
      () => ctx.create(), gr.loading || !agents.length, 'btn-primary'));
    shell.appendChild(panel);
    renderHistory(shell, ctx);
  }

  function renderHistory(shell, ctx) {
    const games = (ctx.gr.games || []).filter((g) => g.gameType === 'werewolf');
    const history = card(`狼人杀历史（${games.length}）`);
    const finished = games.filter((g) => g.phase === 'finished');
    if (finished.length) {
      history.appendChild(button('清空已结束', () => {
        if (window.confirm(`确认清空 ${finished.length} 局已结束狼人杀？`)) ctx.clearFinished('werewolf');
      }, ctx.gr.loading, 'btn-ghost-sm'));
    }
    if (!games.length) history.appendChild(node('p', 'game-card-sub', '暂无对局。'));
    for (const game of games) {
      const row = node('div', 'game-history-item');
      const title = node('div', 'game-history-main');
      title.append(node('strong', '', ctx.title(game)), node('p', 'game-card-sub',
        `${game.playMode === 'play' ? '参局' : '观战'} · ${game.phase === 'finished'
          ? (game.winner === 'wolf' ? '狼人胜' : '好人胜')
          : `第 ${game.round} 天 · 进行中`}`));
      const actions = node('div', 'game-history-actions');
      actions.append(button(game.phase === 'finished' ? '复盘' : '进入', () => {
        ctx.gr.activeGame = null;
        ctx.open(game.gameId);
      }), button('删除', () => ctx.remove(game.gameId), false, 'btn-ghost-sm'));
      row.append(title, actions);
      history.appendChild(row);
    }
    shell.appendChild(history);
  }

  function renderPlayback(shell, game, ctx) {
    const { gr } = ctx;
    const busy = gr.stepping || gr.loading;
    const controls = node('div', 'game-playback-bar ww-tools');
    controls.appendChild(segment([['voice', '语音'], ['text', '文字']],
      gr.experienceMode, (value) => ctx.setMode(value), '播报模式'));
    if (game.phase !== 'finished') {
      controls.appendChild(button(gr.autoPlay && !game.paused ? '暂停推进' : '自动推进', async () => {
        const playing = gr.autoPlay && !game.paused;
        if (playing) {
          ctx.pause();
          ctx.render();
          if (gr.stepping) return;
          await ctx.action({ type: 'set_paused', paused: true });
        } else {
          gr.autoPlay = true;
          ctx.unlockVoice();
          if (game.paused) await ctx.action({ type: 'set_paused', paused: false });
          ctx.render();
          ctx.schedule();
        }
      }, gr.loading || (gr.stepping && !gr.autoPlay), 'btn-primary'));
      controls.appendChild(button(gr.stepping ? '裁判 / AI 处理中…' : '单步推进', async () => {
        ctx.pause();
        ctx.unlockVoice();
        if (game.paused) await ctx.action({ type: 'set_paused', paused: false });
        await ctx.step();
      }, busy || game.isHumanTurn));
      controls.appendChild(window.GameAudioControls.stopButton(gr, () => {
        ctx.pause();
        ctx.stopVoice();
        ctx.render();
      }));
      controls.appendChild(segment([[2800, '慢'], [1800, '中'], [900, '快']],
        gr.speedMs, (value) => {
          gr.speedMs = value;
          ctx.render();
          ctx.schedule();
        }, '推进速度'));
    } else {
      controls.appendChild(window.GameAudioControls.stopButton(gr, () => {
        ctx.pause();
        ctx.stopVoice();
        ctx.render();
      }));
    }
    if (game.canToggleGodView && game.phase !== 'finished') {
      controls.appendChild(segment([['blind', '盲看'], ['god', '上帝视角']], game.viewMode,
        (value) => ctx.setView(value), '观战视角', gr.loading));
    }
    if (gr.experienceMode === 'voice' && gr.ttsNeedsGesture) {
      controls.appendChild(button('点击开启声音', () => {
        ctx.unlockVoice();
        ctx.render();
        ctx.schedule();
      }, false));
    }
    if (gr.wwAudioError) {
      controls.appendChild(button('重试播报', () => {
        ctx.unlockVoice();
        ctx.render();
      }, false));
    }
    shell.appendChild(controls);
  }

  function renderMatch(shell, game, ctx) {
    const finished = game.phase === 'finished';
    const night = game.phase.startsWith('night_');
    shell.classList.add('ww-shell', finished ? 'ww-finished' : night ? 'ww-night' : 'ww-day');
    const header = node('div', 'game-header-bar');
    const title = node('div', 'game-breadcrumb');
    title.append(button('← 大厅', () => ctx.lobby(), false, 'btn-ghost-sm'),
      node('strong', '', ctx.title(game)));
    header.appendChild(title);
    const phase = node('span', 'game-pill', finished ? '终局复盘'
      : `第 ${game.round} 天 · ${night ? '夜晚' : '白天'} · ${PHASES[game.phase] || '阶段进行中'}`);
    phase.setAttribute('role', 'status');
    header.appendChild(phase);
    shell.appendChild(header);
    shell.appendChild(node('p', 'ww-locked-note', game.playMode === 'play'
      ? '参局视角已锁定 · 不可转观战 / 接管 / 切换上帝视角'
      : '全 AI 观战 · 不可中途接管'));
    if (game.myRole) {
      shell.appendChild(node('p', 'game-word-card', `你的身份：${ROLES[game.myRole] || game.myRole}`));
    }
    if (finished) {
      const result = card(game.winner === 'wolf' ? '狼人阵营获胜' : '好人阵营获胜', game.winReason || '');
      result.appendChild(node('p', 'game-card-sub', '以下展示服务端已揭晓的身份与全部频道记录。'));
      shell.appendChild(result);
      renderPostGameReview(shell, game, ctx);
    }
    renderPlayback(shell, game, ctx);
    window.WerewolfStage?.render(shell, game, ctx.gr, () => {
      ctx.pause();
      ctx.stopVoice();
      ctx.render();
    });
    if (ctx.gr.ttsPlaying && ctx.gr.ttsSpeakingText) {
      const speaking = card('正在播报 · 公开信息', ctx.gr.ttsSpeakingAuthor || '裁判');
      speaking.appendChild(node('p', 'ww-log-entry', ctx.gr.ttsSpeakingText));
      shell.appendChild(speaking);
    }
    const status = node('p', 'game-card-sub');
    if (game.aliveCounts) status.textContent = `存活：狼人 ${game.aliveCounts.wolf} · 好人 ${game.aliveCounts.good}`;
    else if (Number.isFinite(game.aliveCount)) status.textContent = `存活 ${game.aliveCount} / 9`;
    if (game.isHumanTurn) status.textContent += ' · 等待你的行动';
    else if (ctx.gr.stepping) status.textContent += ' · 裁判 / AI 正在处理';
    else if (game.paused) status.textContent += ' · 已暂停推进';
    status.setAttribute('role', 'status');
    shell.appendChild(status);
    const seats = node('div', 'ww-seats');
    for (const seat of game.seats || []) {
      const current = seat.seatId === game.currentSpeakerSeatId
        || seat.seatId === game.nextActionableSeatId;
      const el = node('article', `ww-seat${seat.alive ? '' : ' is-out'}${seat.isMe ? ' is-me' : ''}${current ? ' is-current' : ''}`);
      if (window.GameCharacters?.createSprite) {
        el.appendChild(window.GameCharacters.createSprite({
          gameType: 'werewolf',
          role: seat.role,
          personaKey: seat.isMe ? 'human' : '',
          seatNumber: seat.seatNumber,
          alt: `${seat.label || seat.seatNumber}号角色`,
          size: 'stage',
        }));
      }
      el.appendChild(node('strong', 'ww-seat-title', `#${seat.seatNumber} ${seat.isMe ? '你' : seat.label || ''}`));
      el.appendChild(node('span', 'ww-seat-agent', ctx.seatName(seat)));
      if (seat.hostDisplayName) el.appendChild(node('span', 'ww-seat-host', seat.hostDisplayName));
      const badges = node('div', 'ww-tools');
      badges.appendChild(node('span', 'game-pill', seat.alive ? '存活' : '出局'));
      if (seat.role) badges.appendChild(node('span', 'game-pill ww-role', ROLES[seat.role] || seat.role));
      if (current) badges.appendChild(node('span', 'game-pill', ctx.gr.stepping ? '处理中' : '当前行动'));
      el.appendChild(badges);
      seats.appendChild(el);
    }
    shell.appendChild(seats);
    if (!finished) renderHumanAction(shell, game, ctx);
    const channels = game.channels || {};
    renderLog(shell, '公共频道', channels.public || [], game, 'public', false, ctx);
    if (Array.isArray(channels.wolf_private)) {
      renderLog(shell, '狼人私聊 · 非公共信息', channels.wolf_private, game, 'wolf', true, ctx);
    }
    for (const [seatId, entries] of Object.entries(channels.role_private || {})) {
      const seat = (game.seats || []).find((s) => s.seatId === seatId);
      renderLog(shell, `${seatId === game.mySeatId ? '你的' : `#${seat?.seatNumber || seatId} `}角色私密记录`,
        entries, game, `role:${seatId}`, true, ctx);
    }
    if (Array.isArray(channels.god_log)) {
      renderLog(shell, finished ? '完整裁判日志' : '上帝日志 · 非公共信息', channels.god_log,
        game, 'god', true, ctx);
    }
    if (game.speeches?.length) {
      const speeches = card(finished ? '公开发言回放' : '公开发言 · 语音回放');
      for (const speech of game.speeches) {
        const row = node('div', 'ww-log-entry');
        row.append(node('span', 'game-card-sub', `第 ${speech.round} 天 · #${speech.seatNumber || ''} ${speech.seatLabel || ''}`),
          node('p', '', speech.text),
          button('播放发言', () => { ctx.unlockVoice(); ctx.replay(game.gameId, speech); },
            ctx.gr.loading, 'btn-ghost-sm'));
        speeches.appendChild(row);
      }
      shell.appendChild(speeches);
    }
    if (game.roundResults?.length) {
      const rounds = card('每日结算');
      for (const round of game.roundResults) {
        rounds.appendChild(node('p', 'ww-log-entry', `第 ${round.round} 天 · ${round.summary || ''}`));
      }
      shell.appendChild(rounds);
    }
  }

  function formatReviewTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  async function requestPostGameReview(game, ctx, force) {
    const id = game.gameId;
    if (!id || reviewState.get(id)?.loading) return;
    reviewState.set(id, { loading: true, error: '' });
    ctx.render();
    try {
      const res = await fetch(`/api/games/${encodeURIComponent(id)}/review`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(force ? { force: true } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `复盘生成失败 (${res.status})`);
      const review = data.postGameReview || data.review || data.game?.postGameReview || null;
      if (!review) throw new Error('服务端未返回复盘内容，请稍后重试。');
      game.postGameReview = review;
      if (ctx.gr.activeGame?.gameId === id) ctx.gr.activeGame.postGameReview = review;
      reviewState.set(id, { loading: false, error: '' });
    } catch (err) {
      reviewState.set(id, {
        loading: false,
        error: (err && err.message) || '复盘生成失败，请稍后重试。',
      });
    } finally {
      ctx.render();
    }
  }

  function renderMvpPill(label, mvp, variant, seats) {
    if (!mvp) return null;
    const box = node('div', `ww-review-mvp ${variant}`);
    const head = node('div', 'ww-review-mvp-head');
    head.appendChild(node('span', 'game-pill', label));
    if (typeof mvp === 'string') {
      box.append(head, node('p', 'ww-review-text', mvp));
      return box;
    }
    const matched = mvp.seatId ? (seats || []).find((s) => s.seatId === mvp.seatId) : null;
    const seatNumber = mvp.seatNumber || matched?.seatNumber || '';
    const roleKey = mvp.role || matched?.role || '';
    const roleLabel = ROLES[roleKey] || roleKey;
    const seatMeta = [seatNumber ? `#${seatNumber}` : '', roleLabel].filter(Boolean).join(' ');
    if (seatMeta) head.appendChild(node('strong', '', seatMeta));
    box.appendChild(head);
    if (mvp.reason) box.appendChild(node('p', 'ww-review-text', mvp.reason));
    return box;
  }

  function renderPostGameReview(shell, game, ctx) {
    const review = game.postGameReview && typeof game.postGameReview === 'object' ? game.postGameReview : null;
    const state = reviewState.get(game.gameId) || { loading: false, error: '' };
    const panel = node('section', 'game-card ww-card ww-review-card');
    const head = node('div', 'ww-review-head');
    const titleWrap = node('div', 'ww-review-title-wrap');
    titleWrap.appendChild(node('h3', 'game-card-title', 'AI 终局复盘'));
    if (review) {
      const isAi = ['ai', 'agent', 'llm'].includes(String(review.source || '').toLowerCase());
      const stamp = formatReviewTime(review.generatedAt || review.createdAt);
      const badgeText = `${isAi ? 'AI Agent 复盘' : '自动战报复盘'}${stamp ? ` · ${stamp}` : ''}`;
      titleWrap.appendChild(node('span', 'game-pill', badgeText));
    }
    const actionLabel = state.loading ? '复盘生成中…' : (review ? '重新复盘' : '生成 AI 复盘');
    const actionBtn = button(actionLabel, () => requestPostGameReview(game, ctx, Boolean(review)),
      state.loading, review ? 'btn-ghost-sm' : 'btn-primary');
    head.append(titleWrap, actionBtn);
    panel.appendChild(head);
    if (state.error) {
      const errEl = node('p', 'ww-review-error', state.error);
      errEl.setAttribute('role', 'alert');
      panel.appendChild(errEl);
    }
    if (!review) {
      panel.appendChild(node('p', 'game-card-sub',
        '点击「生成 AI 复盘」，基于全场发言与裁判记录总结关键转折、阵营 MVP 与个人复盘建议。'));
      shell.appendChild(panel);
      return;
    }
    if (review.headline) panel.appendChild(node('p', 'ww-review-headline', review.headline));
    if (review.turningPoint) {
      const block = node('div', 'ww-review-block');
      block.append(node('span', 'ww-review-label', '关键转折'),
        node('p', 'ww-review-text', review.turningPoint));
      panel.appendChild(block);
    }
    const goodPill = renderMvpPill('好人 MVP', review.goodMvp, 'is-good', game.seats);
    const wolfPill = renderMvpPill('狼人 MVP', review.wolfMvp, 'is-wolf', game.seats);
    if (goodPill || wolfPill) {
      const mvps = node('div', 'ww-review-mvps');
      if (goodPill) mvps.appendChild(goodPill);
      if (wolfPill) mvps.appendChild(wolfPill);
      panel.appendChild(mvps);
    }
    const highlights = Array.isArray(review.roundHighlights) ? review.roundHighlights.filter(Boolean) : [];
    if (highlights.length) {
      const block = node('div', 'ww-review-block');
      block.appendChild(node('span', 'ww-review-label', '关键回合'));
      const list = node('ul', 'ww-review-list');
      for (const item of highlights) {
        const text = typeof item === 'string'
          ? item
          : `${item.round ? `第 ${item.round} 天：` : ''}${item.summary || item.text || ''}`;
        if (text.trim()) list.appendChild(node('li', '', text));
      }
      if (list.childNodes.length) {
        block.appendChild(list);
        panel.appendChild(block);
      }
    }
    const feedback = typeof review.humanFeedback === 'string' ? review.humanFeedback.trim() : '';
    if (feedback) {
      const tips = node('div', 'ww-review-tips');
      tips.append(node('span', 'ww-review-label', '给你的复盘建议'),
        node('p', 'ww-review-text', feedback));
      panel.appendChild(tips);
    }
    shell.appendChild(panel);
  }

  function renderLog(shell, title, entries, game, channel, privateLog, ctx) {
    if (!Array.isArray(entries)) return;
    const key = `${game.gameId}:${channel}`;
    const wrap = node('details', `game-card ww-channel${privateLog ? ' ww-private' : ''}`);
    wrap.open = expandedLogs.has(key) ? expandedLogs.get(key) : !privateLog || game.phase === 'finished';
    wrap.addEventListener('toggle', () => expandedLogs.set(key, wrap.open));
    wrap.appendChild(node('summary', 'game-card-title', `${title}（${entries.length}）`));
    if (!entries.length) wrap.appendChild(node('p', 'game-card-sub', '暂无记录。'));
    for (const entry of entries) {
      const row = node('article', 'ww-log-entry');
      const seat = (game.seats || []).find((s) => s.seatId === entry.seatId);
      row.append(node('span', 'game-card-sub',
        `第 ${entry.round || 1} 天 · ${PHASES[entry.phase] || '记录'}${seat ? ` · #${seat.seatNumber}` : ''}`),
      node('p', '', entry.text || ''));
      if (channel === 'public' && entry.kind === 'moderator') {
        const replay = button('', () => ctx.replay(game.gameId, entry), false, 'btn-ghost-sm ww-moderator-replay');
        replay.setAttribute('aria-label', '重播裁判公告');
        replay.title = '重播裁判公告';
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.6');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M11 5 5 9H2v6h3l6 4V5ZM15 8c3 2 3 6 0 8m3-11c5 4 5 10 0 14');
        svg.appendChild(path);
        replay.appendChild(svg);
        row.appendChild(replay);
      }
      wrap.appendChild(row);
    }
    shell.appendChild(wrap);
  }

  function renderHumanAction(shell, game, ctx) {
    const allowed = game.allowedActions || {};
    if (!game.isHumanTurn || !ACTIONS[allowed.action]) return;
    const action = allowed.action;
    const key = `${game.gameId}:${game.revision}:${action}`;
    if (!drafts.has(key)) {
      drafts.clear();
      drafts.set(key, { text: '', target: '', potion: 'none' });
    }
    const draft = drafts.get(key);
    const panel = card(`轮到你 · ${PHASES[game.phase] || ACTIONS[action]}`);
    panel.classList.add('ww-human-action');
    const form = node('form', 'ww-human-form');
    const busy = ctx.gr.stepping || ctx.gr.loading || ctx.gr.wwNeedsSync;
    const fieldset = node('fieldset', 'ww-fields');
    fieldset.disabled = busy;
    const textAction = ['wolf_chat', 'last_words', 'speak'].includes(action);
    if (textAction) {
      const label = node('label', 'game-card-sub', action === 'wolf_chat'
        ? '仅狼人可见的密谈内容' : action === 'last_words' ? '你的遗言（公开）' : '你的公开发言');
      const input = node('textarea', 'ww-textarea');
      input.setAttribute('aria-label', label.textContent);
      input.placeholder = label.textContent;
      input.rows = 3;
      input.maxLength = 4000;
      input.value = draft.text;
      input.addEventListener('input', () => {
        draft.text = input.value;
        updateSubmit();
      });
      label.appendChild(input);
      fieldset.appendChild(label);
    }
    let targetSelect;
    let potionSelect;
    const targets = Array.isArray(allowed.validTargets) ? allowed.validTargets : [];
    if (action === 'witch_action') {
      const potions = [['none', '本夜不用药']];
      if (allowed.canSave && allowed.witchVictimSeatId
        && allowed.witchVictimSeatId !== game.mySeatId) {
        const victim = (game.seats || []).find((s) => s.seatId === allowed.witchVictimSeatId);
        potions.push(['save', `使用解药：救 #${victim?.seatNumber || '?'}（不可自救）`]);
      }
      if (allowed.canPoison) potions.push(['poison', '使用毒药']);
      if (!potions.some(([value]) => value === draft.potion)) draft.potion = 'none';
      potionSelect = select(potions, draft.potion, '女巫用药方式', (value) => {
        draft.potion = value;
        targetSelect.disabled = value !== 'poison';
        updateSubmit();
      });
      fieldset.append(node('p', 'game-card-sub', '同一夜只能使用一瓶药；解药耗尽后不显示刀口。'), potionSelect);
    }
    if (['wolf_kill', 'seer_check', 'hunter_shoot', 'vote', 'witch_action'].includes(action)) {
      targetSelect = select([['', action === 'witch_action' ? '选择毒药目标' : '选择目标'],
        ...targets.map((target) => [target.seatId, `#${target.seatNumber} ${target.label || ''}`])],
      draft.target, action === 'witch_action' ? '毒药目标' : '行动目标', (value) => {
        draft.target = value;
        updateSubmit();
      });
      if (action === 'witch_action') targetSelect.disabled = draft.potion !== 'poison';
      fieldset.appendChild(targetSelect);
    }
    const actions = node('div', 'ww-tools');
    const submit = button(ACTIONS[action], () => {});
    submit.type = 'submit';
    submit.className = 'btn-primary';
    actions.appendChild(submit);
    if (allowed.canSkip) {
      actions.appendChild(button(action === 'vote' ? '弃票' : action === 'hunter_shoot' ? '不开枪' : '跳过',
        () => {
          if (action === 'witch_action') send({ save: false });
          else send(textAction ? { text: '' } : {});
        }, busy, 'btn-secondary'));
    }
    function updateSubmit() {
      submit.disabled = busy || (textAction && !draft.text.trim())
        || (targetSelect && action !== 'witch_action' && !draft.target)
        || (action === 'witch_action' && draft.potion === 'poison' && !draft.target);
    }
    function send(fields) {
      if (ctx.gr.stepping || ctx.gr.loading || ctx.gr.activeGame?.revision !== game.revision) return;
      ctx.humanAction({ action, revision: game.revision, ...fields });
    }
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      if (textAction) send({ text: draft.text.trim() });
      else if (action === 'witch_action') {
        send({ save: draft.potion === 'save',
          ...(draft.potion === 'poison' ? { poisonTargetSeatId: draft.target } : {}) });
      } else send({ targetSeatId: draft.target });
    });
    fieldset.appendChild(actions);
    form.appendChild(fieldset);
    panel.appendChild(form);
    updateSubmit();
    shell.appendChild(panel);
  }

  window.WerewolfGame = Object.freeze({ creationBody, renderSwitcher, renderLobby, renderMatch });
})();
