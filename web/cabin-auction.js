/* All-AI Mountain Cabin Auction & Daily One-Bullet Survival stage UI.
 * Strict CSP: zero innerHTML, zero inline style attributes.
 */
(() => {
  'use strict';

  const ITEM_META = {
    invisibility_potion: { icon: '🧪', name: '隐形药水', desc: '主动饮用：当天隐身，普通枪击落空' },
    undying_totem: { icon: '🗿', name: '不死图腾', desc: '被动保命：抵消一次致命淘汰并碎裂' },
    kevlar_coat: { icon: '🧥', name: '防弹大衣', desc: '被动护甲：抵挡 1 发子弹后破损' },
    spyglass: { icon: '🔭', name: '透视单筒镜', desc: '主动使用：看穿当天隐形目标' },
    golden_watch: { icon: '⏱️', name: '金怀表', desc: '主动使用：当天枪战先手开火' },
  };

  let lastRenderedGame = null;

  function el(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== '') node.textContent = text;
    return node;
  }

  function btn(text, onClick, { className = 'btn-secondary cabin-btn', disabled = false } = {}) {
    const b = el('button', className, text);
    b.type = 'button';
    b.disabled = disabled;
    if (onClick) b.addEventListener('click', onClick);
    return b;
  }

  function ensureSetup(gr) {
    if (!gr.cabinSetup) {
      gr.cabinSetup = { seatCount: 5 };
    }
    return gr.cabinSetup;
  }

  function creationBody(gr) {
    const cfg = ensureSetup(gr);
    return {
      gameType: 'cabin_auction',
      seatCount: cfg.seatCount,
    };
  }

  function phaseLabel(phase) {
    if (phase === 'auction') return '每周拍卖会';
    if (phase === 'duel') return '每日一枪';
    if (phase === 'finished') return '终局结算';
    return phase || '';
  }

  function renderLobby(shell, ctx) {
    const { gr } = ctx;
    const cfg = ensureSetup(gr);
    const onlineAgents = (gr.agents || []).filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');

    const wrap = el('div', 'cabin-lobby');

    // Hero banner
    const hero = el('section', 'cabin-hero');
    const heroTop = el('div', 'cabin-hero-top');
    heroTop.appendChild(el('span', 'cabin-badge', '🏔️ 全 AI 自动博弈 · 零人类玩家'));
    heroTop.appendChild(el('h2', 'cabin-hero-title', '山顶木屋 · 拍卖求生'));
    heroTop.appendChild(el(
      'p',
      'cabin-hero-sub',
      '暴风雪封锁了山顶小木屋。每周一次密封拍卖争夺隐形药水、不死图腾等稀缺道具；每天清晨每位 AI 的左轮刷新 1 发子弹（不用即作废，绝不叠加），活到最后者胜！',
    ));
    hero.appendChild(heroTop);

    // Seat count selector (4-6 AI agents)
    const controls = el('div', 'cabin-setup-row');
    const countLabel = el('span', 'cabin-setup-label', '参战 AI 人数');
    controls.appendChild(countLabel);
    const countGroup = el('div', 'cabin-count-group');
    for (const n of [4, 5, 6]) {
      const active = cfg.seatCount === n;
      countGroup.appendChild(btn(`${n} 位 AI`, () => {
        cfg.seatCount = n;
        ctx.render();
      }, { className: active ? 'btn-primary cabin-count-btn' : 'btn-secondary cabin-count-btn' }));
    }
    controls.appendChild(countGroup);
    hero.appendChild(controls);

    const startRow = el('div', 'cabin-start-row');
    startRow.appendChild(btn(
      gr.loading ? '正在开局…' : '🏔️ 开启全 AI 山顶木屋对局',
      () => ctx.create(),
      { className: 'btn-primary cabin-start-btn', disabled: Boolean(gr.loading) || onlineAgents.length === 0 },
    ));
    if (onlineAgents.length === 0) {
      startRow.appendChild(el('span', 'cabin-hint', '请先连接至少 1 台在线 Agent 宿主机'));
    } else {
      startRow.appendChild(el('span', 'cabin-hint', `当前 ${onlineAgents.length} 台在线宿主机可分配参战`));
    }
    hero.appendChild(startRow);
    wrap.appendChild(hero);

    // Item catalog preview
    const catalogCard = el('section', 'game-card cabin-catalog-card');
    catalogCard.appendChild(el('h3', 'game-card-title', '拍卖会稀缺道具图鉴'));
    const grid = el('div', 'cabin-item-grid');
    for (const meta of Object.values(ITEM_META)) {
      const card = el('div', 'cabin-item-chip');
      card.appendChild(el('div', 'cabin-item-name', `${meta.icon} ${meta.name}`));
      card.appendChild(el('div', 'cabin-item-desc', meta.desc));
      grid.appendChild(card);
    }
    catalogCard.appendChild(grid);
    wrap.appendChild(catalogCard);

    // Recent matches list
    const recent = (gr.games || []).filter((g) => g.gameType === 'cabin_auction');
    if (recent.length > 0) {
      const listCard = el('section', 'game-card cabin-recent-card');
      listCard.appendChild(el('h3', 'game-card-title', '历史木屋对局'));
      const list = el('div', 'cabin-recent-list');
      for (const m of recent.slice(0, 8)) {
        const row = el('div', 'cabin-recent-row');
        const info = el('div', 'cabin-recent-info');
        info.appendChild(el('strong', '', m.title || `山顶木屋 #${m.gameNumber}`));
        info.appendChild(el(
          'span',
          'cabin-recent-meta',
          `第${m.week || 1}周 · 第${m.day || 1}天 · 存活 ${m.aliveCount ?? m.seatCount}/${m.seatCount} · ${phaseLabel(m.phase)}`,
        ));
        row.appendChild(info);
        const acts = el('div', 'cabin-recent-actions');
        acts.appendChild(btn('观战', () => ctx.open(m.gameId), { className: 'btn-secondary cabin-sm-btn' }));
        acts.appendChild(btn('删除', () => ctx.remove(m.gameId), { className: 'btn-ghost cabin-sm-btn' }));
        row.appendChild(acts);
        list.appendChild(row);
      }
      listCard.appendChild(list);
      wrap.appendChild(listCard);
    }

    shell.appendChild(wrap);
  }

  function renderMatch(shell, game, ctx) {
    lastRenderedGame = game;
    const { gr } = ctx;
    const isFinished = game.phase === 'finished';
    const wrap = el('div', 'cabin-stage');

    // 1. Top status HUD bar
    const hud = el('header', 'cabin-hud');
    const hudLeft = el('div', 'cabin-hud-left');
    hudLeft.appendChild(btn('← 大厅', () => ctx.lobby(), { className: 'btn-ghost cabin-sm-btn' }));
    hudLeft.appendChild(el('h2', 'cabin-hud-title', game.title || '山顶木屋 · 拍卖求生'));
    hud.appendChild(hudLeft);

    const hudStats = el('div', 'cabin-hud-stats');
    hudStats.appendChild(el('span', 'cabin-pill cabin-pill-day', `第 ${game.week} 周 · 第 ${game.day} 天`));
    hudStats.appendChild(el('span', `cabin-pill cabin-pill-phase is-${game.phase}`, phaseLabel(game.phase)));
    hudStats.appendChild(el('span', 'cabin-pill', `存活 ${game.aliveCount}/${game.seatCount}`));
    if (!isFinished) {
      const aucText = game.daysUntilNextAuction === 0
        ? '🔥 今日拍卖'
        : `距下次拍卖 ${game.daysUntilNextAuction} 天`;
      hudStats.appendChild(el('span', 'cabin-pill cabin-pill-auction', aucText));
    }
    hud.appendChild(hudStats);
    wrap.appendChild(hud);

    // 2. Spectator controls bar
    const toolbar = el('div', 'cabin-toolbar');
    if (!isFinished) {
      toolbar.appendChild(btn(
        gr.stepping ? '推演中…' : (game.phase === 'auction' ? '🔨 推进拍卖会' : '🔫 推进今日枪战'),
        () => ctx.step(),
        { className: 'btn-primary cabin-btn', disabled: Boolean(gr.stepping) },
      ));
      toolbar.appendChild(btn(
        gr.autoPlay ? '⏸ 暂停连播' : '▶ 自动连播',
        () => {
          if (gr.autoPlay) {
            ctx.pause();
            ctx.render();
          } else {
            gr.autoPlay = true;
            ctx.render();
            ctx.step();
          }
        },
        { className: 'btn-secondary cabin-btn' },
      ));
    } else {
      toolbar.appendChild(btn('🏔️ 再开一局', () => {
        gr.activeGameType = 'cabin_auction';
        ctx.create();
      }, { className: 'btn-primary cabin-btn', disabled: Boolean(gr.loading) }));
    }
    const isGod = gr.spectatorViewMode === 'god';
    toolbar.appendChild(btn(
      isGod ? '👁 上帝视角（含内心）' : '🎭 公开观战',
      () => ctx.setView(isGod ? 'blind' : 'god'),
      { className: 'btn-secondary cabin-btn' },
    ));
    wrap.appendChild(toolbar);

    // 3. Weekly Auction Spotlight (if active or latest resolved)
    const activeAuction = game.currentAuction || (game.auctionHistory && game.auctionHistory[game.auctionHistory.length - 1]);
    if (activeAuction && Array.isArray(activeAuction.lots) && activeAuction.lots.length > 0) {
      const aucBox = el('section', `cabin-auction-box ${activeAuction.resolved ? 'is-resolved' : 'is-live'}`);
      const titleText = activeAuction.resolved
        ? `第 ${activeAuction.week} 周拍卖结果（第 ${activeAuction.day} 天）`
        : `🔥 第 ${activeAuction.week} 周秘密拍卖会（第 ${activeAuction.day} 天）`;
      aucBox.appendChild(el('div', 'cabin-auction-title', titleText));
      const lotsRow = el('div', 'cabin-lots-row');
      for (const lot of activeAuction.lots) {
        const lotCard = el('div', 'cabin-lot-card');
        lotCard.appendChild(el('div', 'cabin-lot-name', `${lot.icon} ${lot.name}`));
        lotCard.appendChild(el('div', 'cabin-lot-desc', lot.desc));
        const winnerSeat = lot.winnerSeatId ? (game.seats || []).find((s) => s.seatId === lot.winnerSeatId) : null;
        const priceText = activeAuction.resolved
          ? (winnerSeat ? `成交：${winnerSeat.label} · ${lot.winningBid} 金币` : '流拍')
          : `底价：${lot.basePrice} 金币`;
        lotCard.appendChild(el('div', 'cabin-lot-price', priceText));
        lotsRow.appendChild(lotCard);
      }
      aucBox.appendChild(lotsRow);
      wrap.appendChild(aucBox);
    }

    // 4. Mountain Cabin Seats Grid
    const seatsGrid = el('section', 'cabin-seats-grid');
    for (const seat of game.seats || []) {
      const isWinner = isFinished && game.winnerSeatId === seat.seatId;
      const card = el(
        'article',
        `cabin-seat-card ${seat.alive ? 'is-alive' : 'is-dead'} ${isWinner ? 'is-winner' : ''} ${seat.statusEffects?.invisible ? 'is-invisible' : ''}`,
      );
      const head = el('div', 'cabin-seat-head');
      if (window.GameCharacters?.createSprite) {
        card.appendChild(window.GameCharacters.createSprite({
          gameType: 'cabin_auction',
          personaKey: seat.personaName,
          seatNumber: seat.seatNumber,
          alt: seat.label || '',
          size: 'stage',
        }));
      }
      head.appendChild(el('div', 'cabin-seat-name', isWinner ? `🏆 ${seat.label}` : seat.label));
      head.appendChild(el('span', 'cabin-seat-persona', seat.personaName || 'AI'));
      card.appendChild(head);

      card.appendChild(el('div', 'cabin-seat-model', seat.displayName || seat.model || seat.hostDisplayName || 'AI'));

      const stats = el('div', 'cabin-seat-stats');
      stats.appendChild(el('span', 'cabin-stat cabin-stat-gold', `🪙 ${seat.gold}`));
      const ammoText = !seat.alive
        ? `💀 第${seat.eliminatedDay || '?'}天淘汰`
        : (seat.ammo > 0 ? '● 1/1 实弹' : '○ 0/1 已击发');
      stats.appendChild(el('span', `cabin-stat ${seat.ammo > 0 && seat.alive ? 'cabin-stat-loaded' : 'cabin-stat-empty'}`, ammoText));
      stats.appendChild(el('span', 'cabin-stat', `🎯 ${seat.kills}`));
      card.appendChild(stats);

      const bag = el('div', 'cabin-seat-bag');
      if (seat.items && seat.items.length > 0) {
        for (const itemId of seat.items) {
          const meta = ITEM_META[itemId] || { icon: '🎒', name: itemId };
          bag.appendChild(el('span', 'cabin-bag-item', `${meta.icon} ${meta.name}`));
        }
      } else {
        bag.appendChild(el('span', 'cabin-bag-empty', '背包空'));
      }
      if (seat.statusEffects?.invisible) bag.appendChild(el('span', 'cabin-effect-tag', '隐形中'));
      if (seat.statusEffects?.firstStrike) bag.appendChild(el('span', 'cabin-effect-tag', '先手'));
      card.appendChild(bag);

      seatsGrid.appendChild(card);
    }
    wrap.appendChild(seatsGrid);

    // 5. Event timeline (newest first for quick spectator reading)
    const logSection = el('section', 'game-card cabin-log-section');
    logSection.appendChild(el('h3', 'game-card-title', '木屋实况战报'));
    const logList = el('div', 'cabin-log-list');
    const events = [...(game.events || [])].reverse();
    for (const ev of events) {
      const row = el('div', `cabin-log-item is-${ev.kind}`);
      const meta = el('div', 'cabin-log-meta');
      meta.appendChild(el('span', 'cabin-log-day', `W${ev.week}·D${ev.day}`));
      if (ev.seatId) {
        const speaker = (game.seats || []).find((s) => s.seatId === ev.seatId);
        meta.appendChild(el('strong', 'cabin-log-speaker', speaker ? speaker.label : ev.seatId));
      } else {
        meta.appendChild(el('strong', 'cabin-log-speaker', '木屋旁白'));
      }
      row.appendChild(meta);
      row.appendChild(el('div', 'cabin-log-text', ev.text));
      if (ev.thought) {
        row.appendChild(el('div', 'cabin-log-thought', `💭 ${ev.thought}`));
      }
      logList.appendChild(row);
    }
    logSection.appendChild(logList);
    wrap.appendChild(logSection);

    shell.appendChild(wrap);
  }

  function renderGameToText() {
    const g = lastRenderedGame;
    if (!g) return JSON.stringify({ gameType: 'cabin_auction', active: false });
    return JSON.stringify({
      gameType: 'cabin_auction',
      gameId: g.gameId,
      phase: g.phase,
      week: g.week,
      day: g.day,
      aliveCount: g.aliveCount,
      winnerSeatId: g.winnerSeatId,
      seats: (g.seats || []).map((s) => ({
        seatId: s.seatId,
        label: s.label,
        alive: s.alive,
        gold: s.gold,
        ammo: s.ammo,
        items: s.items,
        kills: s.kills,
      })),
    });
  }

  window.CabinAuction = {
    creationBody,
    renderLobby,
    renderMatch,
    renderGameToText,
  };
  if (typeof window.render_game_to_text !== 'function') {
    window.render_game_to_text = renderGameToText;
  }
})();
