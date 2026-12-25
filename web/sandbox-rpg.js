/* Director-only sandbox projection; private material never enters the public audio queue. */
(() => {
  'use strict';
  const drafts = new Map();
  const WORLD = [['title', '标题'], ['worldSetting', '世界设定'], ['toneRules', '基调规则'], ['sceneState', '当前场景']];
  const ACTOR = [['name', '姓名'], ['roleTitle', '身份'], ['personality', '性格'],
    ['publicBio', '公开背景'], ['secretGoal', '秘密目标'], ['voice', '声音']];
  const GAMES = [['undercover', '谁是卧底'], ['werewolf', '九人狼人杀'], ['sandbox_rpg', '角色扮演沙盒'], ['cabin_auction', '山顶木屋拍卖']];

  function node(tag, className = '', text = '') {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    return el;
  }
  function button(text, run, disabled = false, type = 'button') {
    const el = node('button', 'btn-secondary', text);
    el.type = type;
    el.disabled = disabled;
    if (run) el.addEventListener('click', run);
    return el;
  }
  function card(title, description = '') {
    const el = node('section', 'game-card rpg-card');
    el.appendChild(node('h3', 'game-card-title', title));
    if (description) el.appendChild(node('p', 'game-card-sub', description));
    return el;
  }
  function field(parent, label, value, change, multiline = false) {
    const wrap = node('label', 'rpg-field', label);
    const input = node(multiline ? 'textarea' : 'input');
    input.setAttribute('aria-label', label);
    input.value = value ?? '';
    if (multiline) input.rows = 3;
    else input.type = 'text';
    input.addEventListener('input', () => change(input.value));
    wrap.appendChild(input);
    parent.appendChild(wrap);
    return input;
  }
  function select(parent, label, options, value, change) {
    const wrap = node('label', 'rpg-field', label);
    const el = node('select');
    el.setAttribute('aria-label', label);
    for (const [key, title] of options) {
      const option = node('option', '', title);
      option.value = key;
      el.appendChild(option);
    }
    el.value = value;
    el.addEventListener('change', () => change(el.value));
    wrap.appendChild(el);
    parent.appendChild(wrap);
    return el;
  }
  function details(parent, title, draft, key, open = false) {
    const el = node('details', 'rpg-details');
    el.open = draft[key] ?? open;
    el.addEventListener('toggle', () => { draft[key] = el.open; });
    el.appendChild(node('summary', '', title));
    parent.appendChild(el);
    return el;
  }
  function form(parent, label, submit) {
    const el = node('form', 'rpg-form');
    el.setAttribute('aria-label', label);
    el.addEventListener('submit', (event) => { event.preventDefault(); return submit(); });
    parent.appendChild(el);
    return el;
  }
  const agents = (gr) => (gr.agents || []).filter((a) => a.online && a.hostId && a.hostId !== 'rule-bot');
  function assignAgents(config, ctx) {
    const online = agents(ctx.gr);
    config.customSeats.forEach((seat, index) => {
      const agent = online.find((a) => a.hostId === seat.hostId) || online[index % online.length];
      seat.hostId = agent?.hostId || '';
      const models = agent ? ctx.models(agent) : [];
      if (!models.includes(seat.model)) seat.model = models[0] || agent?.defaultModel || '';
    });
  }
  function applyTemplate(gr, template) {
    gr.sandboxSetup = {
      templateId: template.id, ...Object.fromEntries(WORLD.map(([key]) => [key, template[key] || ''])),
      customSeats: (template.customSeats || template.seats || []).slice(0, 6).map((seat) => ({ ...seat })),
    };
    while (gr.sandboxSetup.customSeats.length < 2) gr.sandboxSetup.customSeats.push({ name: '新角色' });
    return gr.sandboxSetup;
  }
  function setup(gr) {
    if (!gr.sandboxSetup && gr.sandboxTemplates?.length) applyTemplate(gr, gr.sandboxTemplates[0]);
    return gr.sandboxSetup;
  }
  function creationBody(gr) {
    const config = setup(gr);
    return {
      gameType: 'sandbox_rpg', templateId: config.templateId,
      ...Object.fromEntries(WORLD.map(([key]) => [key, config[key] || ''])),
      customSeats: config.customSeats.map((seat) => Object.fromEntries(
        [...ACTOR.map(([key]) => key), 'hostId', 'model'].map((key) => [key, seat[key] || '']))),
    };
  }
  function renderSwitcher(shell, ctx) {
    const nav = node('nav', 'rpg-switch');
    nav.setAttribute('aria-label', '选择游戏');
    for (const [type, name] of GAMES) {
      const el = button(name, () => {
        ctx.gr.activeGameType = type;
        ctx.gr.error = '';
        ctx.render();
      }, Boolean(ctx.gr.loading));
      el.setAttribute('aria-pressed', String(ctx.gr.activeGameType === type));
      nav.appendChild(el);
    }
    shell.appendChild(nav);
  }
  function renderLobby(shell, ctx) {
    const { gr } = ctx;
    shell.classList.add('rpg-shell');
    const config = setup(gr);
    const header = card('角色扮演沙盒 · 导演工作室', '你掌控世界和秘密，AI 演员即兴对话。仅导演可见本局。');
    header.appendChild(button('刷新在线节点与模板', () => ctx.refresh(), Boolean(gr.loading)));
    const templates = node('div', 'rpg-tools');
    for (const template of gr.sandboxTemplates || []) {
      templates.appendChild(button(template.title || template.id, () => {
        applyTemplate(gr, template);
        ctx.render();
      }, Boolean(gr.loading)));
    }
    header.appendChild(templates);
    shell.appendChild(header);
    if (!config) {
      shell.appendChild(node('p', 'game-card-sub', '正在等待服务端沙盒模板，请刷新重试。'));
      return;
    }
    assignAgents(config, ctx);
    const world = card('世界与开场', '模板一键填充，所有字段都可编辑；秘密目标仅导演与对应演员可见。');
    for (const [key, title] of WORLD) field(world, title, config[key], (value) => { config[key] = value; }, key !== 'title');
    shell.appendChild(world);
    const cast = card(`演员阵容 · ${config.customSeats.length} / 6`, `${agents(gr).length} 个在线节点 · 支持同机不同模型与 Copilot / DSH 混搭`);
    const grid = node('div', 'rpg-cast');
    config.customSeats.forEach((seat, index) => {
      const el = card(`角色 ${index + 1}`);
      for (const [key, title] of ACTOR) field(el, `角色 ${index + 1} · ${title}`, seat[key],
        (value) => { seat[key] = value; }, ['publicBio', 'secretGoal'].includes(key));
      select(el, `角色 ${index + 1} · 在线节点`, agents(gr).map((a) =>
        [a.hostId, `${a.displayName || a.hostName || a.hostId} · ${ctx.adapterLabel(a)}`]), seat.hostId, (value) => {
        seat.hostId = value; seat.model = ''; assignAgents(config, ctx); ctx.render();
      });
      const agent = agents(gr).find((a) => a.hostId === seat.hostId);
      select(el, `角色 ${index + 1} · 模型`, (agent ? ctx.models(agent) : []).map((m) => [m, m]),
        seat.model, (value) => { seat.model = value; });
      el.appendChild(button(`移除角色 ${index + 1}`, () => {
        if (config.customSeats.length <= 2) return;
        config.customSeats.splice(index, 1); ctx.render();
      }, config.customSeats.length <= 2));
      grid.appendChild(el);
    });
    cast.append(grid, button('添加角色', () => {
      if (config.customSeats.length >= 6) return;
      config.customSeats.push({ name: `角色 ${config.customSeats.length + 1}` });
      assignAgents(config, ctx); ctx.render();
    }, config.customSeats.length >= 6));
    cast.appendChild(button(gr.loading ? '创建中…' : '开启沙盒', () => ctx.create(),
      Boolean(gr.loading) || !agents(gr).length || config.customSeats.some((s) => !s.hostId || !s.model)));
    shell.appendChild(cast);
    const history = card('我的沙盒');
    for (const game of (gr.games || []).filter((g) => g.gameType === 'sandbox_rpg')) {
      const row = node('div', 'rpg-tools');
      row.append(node('span', '', game.title || '角色扮演沙盒'),
        button('进入', () => ctx.open(game.gameId)),
        button('删除', () => ctx.remove(game.gameId)));
      history.appendChild(row);
    }
    shell.appendChild(history);
  }
  function draftFor(game) {
    if (!drafts.has(game.gameId)) drafts.set(game.gameId, {
      event: '', whisper: '', whisperSeat: game.seats[0]?.seatId || '', prioritize: true,
      world: {}, actors: {}, open: {},
    });
    return drafts.get(game.gameId);
  }
  function playback(shell, game, ctx) {
    const { gr } = ctx;
    const tools = node('div', 'rpg-tools');
    tools.setAttribute('aria-label', '舞台控制');
    for (const [mode, title] of [['voice', '语音'], ['text', '文字']]) {
      const el = button(title, () => ctx.setMode(mode));
      el.setAttribute('aria-pressed', String(gr.experienceMode === mode));
      tools.appendChild(el);
    }
    const stop = () => {
      ctx.pause(); ctx.stopVoice(); ctx.render();
      return ctx.action({ type: 'set_paused', paused: true });
    };
    tools.append(button(gr.autoPlay && !game.paused ? '暂停推进' : '自动推进', async () => {
      if (gr.autoPlay && !game.paused) {
        ctx.pause(); ctx.render();
        await ctx.action({ type: 'set_paused', paused: true });
      } else {
        gr.autoPlay = true;
        ctx.unlockVoice();
        if (game.paused && !await ctx.action({ type: 'set_paused', paused: false })) return;
        ctx.render(); ctx.schedule();
      }
    }, Boolean(gr.loading)), button('单步推进', () => {
      gr.autoPlay = false;
      ctx.pause(); ctx.unlockVoice(); return ctx.step();
    }, Boolean(gr.stepping || gr.loading || game.pendingTurn)),
    window.GameAudioControls.stopButton(gr, stop));
    select(tools, '推进速度', [['2800', '慢'], ['1800', '正常'], ['900', '快']], String(gr.speedMs), (value) => {
      gr.speedMs = Number(value); ctx.schedule();
    });
    if (gr.ttsNeedsGesture || gr.wwAudioError) tools.appendChild(button('重试播报 / 开启声音', () => {
      ctx.unlockVoice(); ctx.render(); ctx.schedule();
    }));
    shell.appendChild(tools);
  }
  function stage(shell, game, ctx) {
    const { gr } = ctx;
    window.WerewolfStage.cleanup(gr);
    const speaking = Boolean(gr.ttsPlaying);
    const thinking = Boolean(gr.stepping || game.pendingTurn);
    const seatId = speaking ? gr.ttsSpeakingSeatId : game.pendingTurn?.seatId || game.nextActionableSeatId;
    const seat = game.seats.find((s) => s.seatId === seatId);
    const el = card(speaking ? `${seat?.name || '导演'} · 公开播报` : `舞台 · 第 ${game.round || 1} 轮`,
      gr.ttsSpeakingText && speaking ? gr.ttsSpeakingText : game.sceneState || '等待开场');
    const status = node('p', 'rpg-status');
    status.setAttribute('aria-label', '当前演员状态');
    status.setAttribute('role', 'status');
    const key = speaking ? `speech:${gr.ttsSpeakingKey}` : thinking ? `thinking:${game.gameId}:${seatId}` : '';
    if (!key) gr.wwStageWork = null;
    else if (gr.wwStageWork?.key !== key) {
      const pendingStart = game.pendingTurn?.startedAt;
      const parsed = typeof pendingStart === 'number' ? pendingStart : Date.parse(pendingStart);
      gr.wwStageWork = { key, start: !speaking && Number.isFinite(parsed) ? parsed : Date.now() };
    }
    const update = (initial = false) => {
      if (!gr.active || gr.view !== 'match' || (!initial && el.isConnected === false)) {
        window.WerewolfStage.cleanup(gr, { reset: true }); return;
      }
      const elapsed = gr.wwStageWork ? Math.max(0, Math.floor((Date.now() - gr.wwStageWork.start) / 1000)) : 0;
      status.textContent = speaking ? `${seat?.name || '导演'} · 正在播报 · ${elapsed} 秒`
        : thinking ? `${seat?.name || '演员'} · 正在思考 · 已用 ${elapsed} 秒${game.paused || !gr.autoPlay ? ' · 返回后暂停' : ''}`
          : game.paused || !gr.autoPlay ? '已暂停 · 可单步推进或继续自动演出' : '等待下一位演员';
    };
    el.appendChild(status);
    if (gr.wwAudioError) {
      const error = node('p', 'game-error-text', gr.wwAudioError);
      error.setAttribute('role', 'alert'); el.appendChild(error);
    }
    shell.appendChild(el);
    update(true);
    if (speaking || thinking) gr.wwStageTimer = setInterval(update, 1000);
  }
  function actorCards(shell, game, ctx, draft) {
    const grid = node('div', 'rpg-cast');
    for (const seat of game.seats) {
      const name = seat.name || seat.label || seat.seatId;
      const actor = card(`#${seat.seatNumber} ${name} · ${seat.roleTitle || '演员'}`, seat.publicBio);
      actor.appendChild(node('p', 'game-card-sub', `${seat.hostDisplayName || seat.hostId || ''} · ${seat.model || ''}`));
      actor.appendChild(node('p', '', `性格：${seat.personality || '未设置'}`));
      const secret = details(actor, '私密 · 秘密目标', draft.open, `secret:${seat.seatId}`);
      secret.appendChild(node('p', '', seat.secretGoal || '未设置'));
      actor.appendChild(button(`提名 ${name}`, () => ctx.action({ type: 'nominate', seatId: seat.seatId })));
      actor.appendChild(button(`悄悄话给 ${name}`, () => {
        draft.whisperSeat = seat.seatId; draft.open.whisper = true; ctx.render();
      }));
      const editor = details(actor, `编辑 ${name}`, draft.open, `edit:${seat.seatId}`);
      const changes = draft.actors[seat.seatId] ||= {};
      const edit = form(editor, `编辑角色 ${seat.seatId}`, async () => {
        const snapshot = { ...changes };
        if (await ctx.action({ type: 'config', seats: [{ seatId: seat.seatId, ...snapshot }] })) {
          for (const key of Object.keys(snapshot)) if (changes[key] === snapshot[key]) delete changes[key];
        }
      });
      for (const [key, title] of ACTOR) field(edit, `${name} · ${title}`, changes[key] ?? seat[key],
        (value) => { changes[key] = value; }, ['secretGoal', 'publicBio'].includes(key));
      edit.appendChild(button('保存角色', null, false, 'submit'));
      grid.appendChild(actor);
    }
    shell.appendChild(grid);
  }
  function director(shell, game, ctx, draft) {
    const controls = card('导演控制台', '公开事件进入舞台；悄悄话仅对应演员可见，永不播报。导演修改会使进行中的旧回合失效。');
    const eventForm = form(controls, '公开事件表单', async () => {
      const text = draft.event.trim();
      if (!text) return;
      const payload = { type: 'event', text };
      if (draft.eventSeat) payload.seatId = draft.eventSeat;
      if (draft.eventScene?.trim()) payload.sceneState = draft.eventScene.trim();
      if (await ctx.action(payload) && draft.event.trim() === text) { draft.event = ''; ctx.render(); }
    });
    field(eventForm, '公开事件', draft.event, (value) => { draft.event = value; }, true);
    const seats = game.seats.map((s) => [s.seatId, s.name || s.label || s.seatId]);
    select(eventForm, '事件后优先演员', [['', '按当前顺序'], ...seats], draft.eventSeat || '',
      (value) => { draft.eventSeat = value; });
    field(eventForm, '事件后的场景（可选）', draft.eventScene, (value) => { draft.eventScene = value; }, true);
    eventForm.appendChild(button('注入公开事件', null, false, 'submit'));
    const whisperPanel = details(controls, '私密 · 给演员悄悄话', draft.open, 'whisper', true);
    const whisperForm = form(whisperPanel, '悄悄话表单', async () => {
      const text = draft.whisper.trim();
      if (!text) return;
      if (await ctx.action({ type: 'whisper', seatId: draft.whisperSeat, text, prioritize: draft.prioritize })
        && draft.whisper.trim() === text) { draft.whisper = ''; ctx.render(); }
    });
    select(whisperForm, '悄悄话接收演员', seats, draft.whisperSeat, (value) => { draft.whisperSeat = value; });
    field(whisperForm, '悄悄话内容', draft.whisper, (value) => { draft.whisper = value; }, true);
    const check = node('label', 'rpg-check', '让接收演员优先发言');
    const checkbox = node('input');
    checkbox.type = 'checkbox'; checkbox.checked = draft.prioritize;
    checkbox.setAttribute('aria-label', '让接收演员优先发言');
    checkbox.addEventListener('change', () => { draft.prioritize = checkbox.checked; });
    check.appendChild(checkbox); whisperForm.append(check, button('发送悄悄话', null, false, 'submit'));
    const worldPanel = details(controls, '编辑世界配置', draft.open, 'world');
    const worldForm = form(worldPanel, '世界配置表单', async () => {
      const snapshot = { ...draft.world };
      if (await ctx.action({ type: 'config', ...snapshot })) {
        for (const key of Object.keys(snapshot)) if (draft.world[key] === snapshot[key]) delete draft.world[key];
      }
    });
    for (const [key, title] of WORLD) field(worldForm, title, draft.world[key] ?? game[key],
      (value) => { draft.world[key] = value; }, key !== 'title');
    worldForm.appendChild(button('保存世界', null, false, 'submit'));
    shell.appendChild(controls);
  }
  function timeline(shell, game, ctx) {
    const panel = card('导演时间线', '公开事件 / 对话 / 动作与私密提示按发生顺序排列。');
    panel.setAttribute('aria-label', '导演时间线');
    const entries = game.directorTimeline || game.channels?.public || [];
    for (const entry of entries) {
      const privateEntry = entry.kind === 'whisper';
      const seat = game.seats.find((s) => s.seatId === entry.seatId);
      const row = node('article', `rpg-entry${privateEntry ? ' rpg-private' : ''}`);
      row.append(node('strong', '', privateEntry ? `私密 · 仅 ${seat?.name || '演员'} · 不播报`
        : entry.kind === 'moderator' ? '导演 · 公开事件' : `${seat?.name || '演员'} · 对话`),
      node('p', '', entry.text || ''));
      if (entry.action && !privateEntry) row.appendChild(node('p', 'game-card-sub', `动作 · ${entry.action}`));
      if (!privateEntry && ['moderator', 'speech'].includes(entry.kind)) {
        const replay = button('重播', () => ctx.replay(game.gameId, entry));
        replay.setAttribute('aria-label', `重播公开记录 ${entry.id}`);
        row.appendChild(replay);
      }
      panel.appendChild(row);
    }
    if (!entries.length) panel.appendChild(node('p', 'game-card-sub', '等待开场事件。'));
    shell.appendChild(panel);
  }
  function captureFocus() {
    const el = document.activeElement;
    if (!el?.closest?.('.rpg-shell')) return null;
    return { label: el.getAttribute('aria-label'), start: el.selectionStart, end: el.selectionEnd };
  }
  function restoreFocus(shell, saved) {
    if (!saved) return;
    const el = [...shell.querySelectorAll('input,textarea,select')].find((item) => item.getAttribute('aria-label') === saved.label);
    if (!el) return;
    el.focus({ preventScroll: true });
    if (saved.start != null && typeof el.setSelectionRange === 'function') el.setSelectionRange(saved.start, saved.end);
  }
  function renderMatch(shell, game, ctx) {
    shell.classList.add('rpg-shell');
    const draft = draftFor(game);
    const header = node('div', 'rpg-tools');
    header.append(button('← 大厅', () => ctx.lobby()), node('h2', '', game.title || '角色扮演沙盒'),
      node('span', 'game-pill', '导演视角 · 私密'));
    shell.appendChild(header);
    playback(shell, game, ctx);
    stage(shell, game, ctx);
    actorCards(shell, game, ctx, draft);
    director(shell, game, ctx, draft);
    timeline(shell, game, ctx);
  }
  window.SandboxRpg = Object.freeze({ creationBody, renderSwitcher, renderLobby, renderMatch, captureFocus, restoreFocus });
})();
