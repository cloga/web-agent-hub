'use strict';

const crypto = require('node:crypto');
const { sanitizeId } = require('./protocol');
const {
  GAME_PERSONAS,
  MODERATOR_VOICE,
  extractAgentModels,
  formatSeatDisplayName,
  pickSeatVoice,
} = require('./gameEngine');
const promptHelpers = require('./gameCabinAuctionPrompt');

const MIN_CABIN_SEATS = 4;
const MAX_CABIN_SEATS = 6;
const DEFAULT_CABIN_SEATS = 5;
const AUCTION_PERIOD_DAYS = 7;
const INITIAL_GOLD = 100;
const DAILY_SURVIVAL_GOLD = 10;
const WEEKLY_STIPEND_GOLD = 40;
const MAX_DAYS = 35;

const CABIN_PHASES = Object.freeze({
  AUCTION: 'auction',
  DUEL: 'duel',
  FINISHED: 'finished',
});

const CABIN_ITEMS = Object.freeze([
  {
    id: 'invisibility_potion',
    name: '隐形药水',
    icon: '🧪',
    kind: 'active',
    basePrice: 35,
    desc: '主动饮用：当天枪战隐身，普通射击会直接落空。',
  },
  {
    id: 'undying_totem',
    name: '不死图腾',
    icon: '🗿',
    kind: 'passive',
    basePrice: 55,
    desc: '被动保命：受到致命一击时自动碎裂，免除本次淘汰。',
  },
  {
    id: 'kevlar_coat',
    name: '防弹大衣',
    icon: '🧥',
    kind: 'passive',
    basePrice: 30,
    desc: '被动护甲：抵挡 1 发子弹后破损（优先于不死图腾消耗）。',
  },
  {
    id: 'spyglass',
    name: '透视单筒镜',
    icon: '🔭',
    kind: 'active',
    basePrice: 25,
    desc: '主动使用：当天开枪无视目标的隐形药水效果。',
  },
  {
    id: 'golden_watch',
    name: '金怀表',
    icon: '⏱️',
    kind: 'active',
    basePrice: 40,
    desc: '主动使用：当天枪战先手开火，若击倒目标可阻止其当天射击。',
  },
]);

const ITEM_BY_ID = Object.freeze(Object.fromEntries(CABIN_ITEMS.map((item) => [item.id, item])));

const CABIN_AGENT_NAMES = Object.freeze([
  '寒鸦', '霜狼', '松鸮', '赤狐', '雪豹', '苍鹿',
]);

const clean = (value, limit) => String(value || '')
  .replace(/[\u0000-\u0008\u000b-\u001f]/g, '')
  .trim()
  .slice(0, limit);

function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextSeededInt(game, maxExclusive) {
  const rng = mulberry32(game.rngState);
  const val = rng();
  game.rngState = Math.floor(rng() * 0xffffffff) >>> 0;
  return Math.floor(val * maxExclusive);
}

function isAuctionDay(day) {
  return day >= 1 && ((day - 1) % AUCTION_PERIOD_DAYS === 0);
}

function weekOfDay(day) {
  return Math.floor((Math.max(1, day) - 1) / AUCTION_PERIOD_DAYS) + 1;
}

function daysUntilNextAuction(day) {
  const rem = (Math.max(1, day) - 1) % AUCTION_PERIOD_DAYS;
  return rem === 0 ? 0 : AUCTION_PERIOD_DAYS - rem;
}

function pickAuctionLots(game) {
  const pool = [...CABIN_ITEMS];
  const lots = [];
  // Guarantee at least one headline item (invisibility_potion or undying_totem) in every auction.
  const headlineIds = ['invisibility_potion', 'undying_totem'];
  const firstId = headlineIds[nextSeededInt(game, headlineIds.length)];
  const firstIdx = pool.findIndex((item) => item.id === firstId);
  lots.push(pool.splice(firstIdx, 1)[0]);
  const secondIdx = nextSeededInt(game, pool.length);
  lots.push(pool.splice(secondIdx, 1)[0]);
  return lots.map((item, idx) => ({
    lotId: `w${weekOfDay(game.day)}_lot${idx + 1}`,
    itemId: item.id,
    name: item.name,
    icon: item.icon,
    kind: item.kind,
    basePrice: item.basePrice,
    desc: item.desc,
    winnerSeatId: null,
    winningBid: 0,
  }));
}

function appendEvent(game, kind, text, extras = {}) {
  const entry = {
    id: `ca_${++game.logSequence}`,
    sequence: game.logSequence,
    kind,
    day: game.day,
    week: weekOfDay(game.day),
    phase: game.phase,
    text: clean(text, 320),
    createdAt: new Date().toISOString(),
    ...extras,
  };
  game.events.push(entry);
  if (game.events.length > 240) {
    game.events.splice(0, game.events.length - 240);
  }
  return entry;
}

function getAliveSeats(game) {
  return (game.seats || []).filter((s) => s.alive);
}

function createCabinAuctionGame(options = {}) {
  const seatCount = Math.max(
    MIN_CABIN_SEATS,
    Math.min(MAX_CABIN_SEATS, Number(options.seatCount) || DEFAULT_CABIN_SEATS),
  );
  const available = Array.isArray(options.availableAgents)
    ? options.availableAgents.filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot')
    : [];
  const customSeats = Array.isArray(options.customSeats) ? options.customSeats : [];
  const seed = Number.isInteger(options.seed)
    ? (options.seed >>> 0)
    : crypto.randomBytes(4).readUInt32BE(0);

  const usedVoices = new Set();
  const seats = [];
  for (let i = 0; i < seatCount; i += 1) {
    const custom = customSeats[i] || {};
    const persona = GAME_PERSONAS[i % GAME_PERSONAS.length];
    const host = (custom.hostId && available.find((a) => a.hostId === custom.hostId))
      || (available.length > 0 ? available[i % available.length] : null);
    const models = host ? extractAgentModels(host) : [];
    const model = (custom.model && models.includes(custom.model))
      ? custom.model
      : (models[0] || host?.defaultModel || '');
    const voice = pickSeatVoice(persona.name, i, usedVoices);
    const codename = clean(custom.name, 24) || CABIN_AGENT_NAMES[i % CABIN_AGENT_NAMES.length];
    const seat = {
      seatId: `seat_${i + 1}`,
      seatNumber: i + 1,
      seatIndex: i,
      kind: 'ai',
      codename,
      label: `${i + 1}号 ${codename}`,
      personaId: persona.id,
      personaName: persona.name,
      personaHint: persona.hint,
      hostId: host ? sanitizeId(host.hostId) : 'rule-bot',
      hostDisplayName: host ? clean(host.displayName || host.hostId, 40) : '规则机器人',
      adapterType: host ? host.adapterType : 'rule-bot',
      model: host ? model : 'rule-bot',
      voice,
      alive: true,
      eliminatedDay: null,
      eliminatedBy: null,
      gold: INITIAL_GOLD,
      ammo: 1, // Refreshed to exactly 1 every morning, never stacks.
      items: [], // Array of itemIds
      kills: 0,
      shotsFired: 0,
      statusEffects: { invisible: false, spyglass: false, firstStrike: false },
    };
    seat.displayName = formatSeatDisplayName(seat);
    seats.push(seat);
  }

  const now = new Date().toISOString();
  const game = {
    gameId: sanitizeId(options.gameId) || `gm_${crypto.randomUUID()}`,
    gameType: 'cabin_auction',
    memberId: sanitizeId(options.memberId, 'owner'),
    gameNumber: Math.max(1, Number(options.gameNumber) || 1),
    title: clean(options.title, 60) || `山顶木屋 第${Math.max(1, Number(options.gameNumber) || 1)}局`,
    playMode: 'spectate',
    seatCount,
    seats,
    day: 1,
    week: 1,
    round: 1,
    phase: CABIN_PHASES.AUCTION,
    paused: false,
    revision: 0,
    logSequence: 0,
    rngState: seed || 1337,
    currentAuction: null,
    auctionHistory: [],
    pendingActions: { auctionBids: {}, duelMoves: {} },
    pendingTurn: null,
    winnerSeatId: null,
    winnerType: null, // 'survivor' | 'draw'
    events: [],
    createdAt: now,
    updatedAt: now,
  };

  game.currentAuction = {
    week: 1,
    day: 1,
    lots: pickAuctionLots(game),
    resolved: false,
  };
  const lotSummary = game.currentAuction.lots.map((l) => `${l.icon}${l.name}(底价${l.basePrice})`).join('、');
  appendEvent(
    game,
    'moderator',
    `暴风雪封锁了山顶小木屋。${seatCount}位AI各自携${INITIAL_GOLD}金币与一把每日仅刷新1发子弹的左轮手枪入座。第1周拍卖会开幕，今日拍品：${lotSummary}。`,
    { voice: MODERATOR_VOICE },
  );
  return game;
}

function getPendingSeatsForCurrentPhase(game) {
  if (game.phase === CABIN_PHASES.FINISHED) return [];
  const alive = getAliveSeats(game);
  if (game.phase === CABIN_PHASES.AUCTION) {
    const bids = game.pendingActions?.auctionBids || {};
    return alive.filter((s) => !bids[s.seatId]);
  }
  if (game.phase === CABIN_PHASES.DUEL) {
    const moves = game.pendingActions?.duelMoves || {};
    return alive.filter((s) => !moves[s.seatId]);
  }
  return [];
}

function getNextActionableSeat(game) {
  return getPendingSeatsForCurrentPhase(game)[0] || null;
}

function normalizeAuctionSubmission(game, seat, input) {
  const lots = game.currentAuction?.lots || [];
  const rawBids = input?.bids && typeof input.bids === 'object' ? input.bids : {};
  const bids = {};
  const maxGold = Math.max(0, Number(seat.gold) || 0);
  for (const lot of lots) {
    const raw = Number(rawBids[lot.itemId] ?? rawBids[lot.lotId] ?? 0);
    const amount = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    bids[lot.itemId] = (amount >= lot.basePrice && amount <= maxGold) ? amount : 0;
  }
  return {
    bids,
    speech: clean(input?.speech || input?.text || '', 140),
    thought: clean(input?.thought || '', 200),
    source: input?.source || 'agent',
  };
}

function submitAuctionBid(game, seatId, input) {
  if (game.phase !== CABIN_PHASES.AUCTION) {
    return { ok: false, code: 'WRONG_PHASE', error: '当前不是拍卖阶段。' };
  }
  const seat = game.seats.find((s) => s.seatId === seatId && s.alive);
  if (!seat) return { ok: false, code: 'INVALID_SEAT', error: '座位无效或已淘汰。' };
  game.pendingActions ||= { auctionBids: {}, duelMoves: {} };
  game.pendingActions.auctionBids[seatId] = normalizeAuctionSubmission(game, seat, input);
  return { ok: true, game };
}

function resolveAuctionPhase(game) {
  const auction = game.currentAuction;
  if (!auction || auction.resolved) return;
  const alive = getAliveSeats(game);
  const bidsBySeat = game.pendingActions?.auctionBids || {};

  // Publish brief table talk from bidders.
  for (const seat of alive) {
    const sub = bidsBySeat[seat.seatId];
    if (sub?.speech) {
      appendEvent(game, 'speech', sub.speech, {
        seatId: seat.seatId,
        seatNumber: seat.seatNumber,
        voice: seat.voice,
        thought: sub.thought || '',
      });
    }
  }

  const resultsText = [];
  for (const lot of auction.lots) {
    let bestAmount = 0;
    let contenders = [];
    for (const seat of alive) {
      const bid = Number(bidsBySeat[seat.seatId]?.bids?.[lot.itemId] || 0);
      if (bid < lot.basePrice || bid > seat.gold) continue;
      if (bid > bestAmount) {
        bestAmount = bid;
        contenders = [seat];
      } else if (bid === bestAmount && bestAmount > 0) {
        contenders.push(seat);
      }
    }
    if (contenders.length > 0) {
      const winner = contenders.length === 1
        ? contenders[0]
        : contenders[nextSeededInt(game, contenders.length)];
      winner.gold = Math.max(0, winner.gold - bestAmount);
      winner.items.push(lot.itemId);
      lot.winnerSeatId = winner.seatId;
      lot.winningBid = bestAmount;
      resultsText.push(`${lot.icon}${lot.name} 由 ${winner.label} 以 ${bestAmount} 金币拍得`);
    } else {
      resultsText.push(`${lot.icon}${lot.name} 流拍`);
    }
  }

  auction.resolved = true;
  game.auctionHistory.push(structuredClone(auction));
  appendEvent(
    game,
    'auction_result',
    `第${auction.week}周拍卖落槌：${resultsText.join('；')}。夜幕降临，今日枪战开始！`,
    { voice: MODERATOR_VOICE },
  );

  game.pendingActions.auctionBids = {};
  game.phase = CABIN_PHASES.DUEL;
  game.revision += 1;
  game.updatedAt = new Date().toISOString();
}

function normalizeDuelSubmission(game, seat, input) {
  const aliveTargets = getAliveSeats(game).filter((s) => s.seatId !== seat.seatId);
  const validTargetIds = new Set(aliveTargets.map((s) => s.seatId));
  const rawAction = String(input?.action || '').trim().toLowerCase();
  const targetSeatId = validTargetIds.has(input?.targetSeatId) ? input.targetSeatId : '';
  const action = (rawAction === 'shoot' && targetSeatId && seat.ammo > 0) ? 'shoot' : 'hold';

  const rawUse = Array.isArray(input?.useItems)
    ? input.useItems
    : (typeof input?.useItem === 'string' && input.useItem ? [input.useItem] : []);
  const availableCopy = [...seat.items];
  const useItems = [];
  for (const id of rawUse) {
    const item = ITEM_BY_ID[id];
    if (!item || item.kind !== 'active') continue;
    const idx = availableCopy.indexOf(id);
    if (idx >= 0 && !useItems.includes(id)) {
      availableCopy.splice(idx, 1);
      useItems.push(id);
    }
  }

  return {
    action,
    targetSeatId: action === 'shoot' ? targetSeatId : '',
    useItems,
    speech: clean(input?.speech || input?.text || '', 140),
    thought: clean(input?.thought || '', 200),
    source: input?.source || 'agent',
  };
}

function submitDuelMove(game, seatId, input) {
  if (game.phase !== CABIN_PHASES.DUEL) {
    return { ok: false, code: 'WRONG_PHASE', error: '当前不是每日枪战阶段。' };
  }
  const seat = game.seats.find((s) => s.seatId === seatId && s.alive);
  if (!seat) return { ok: false, code: 'INVALID_SEAT', error: '座位无效或已淘汰。' };
  game.pendingActions ||= { auctionBids: {}, duelMoves: {} };
  game.pendingActions.duelMoves[seatId] = normalizeDuelSubmission(game, seat, input);
  return { ok: true, game };
}

function consumeItem(seat, itemId) {
  const idx = seat.items.indexOf(itemId);
  if (idx < 0) return false;
  seat.items.splice(idx, 1);
  return true;
}

function resolveShot(game, shooter, target, usedSpyglass, summaryLines) {
  shooter.ammo = 0;
  shooter.shotsFired += 1;

  if (target.statusEffects.invisible && !usedSpyglass) {
    summaryLines.push(`${shooter.label} 朝 ${target.label} 开枪，但对方正处于隐形状态，子弹打空！`);
    return { killed: false };
  }
  if (target.statusEffects.invisible && usedSpyglass) {
    summaryLines.push(`${shooter.label} 透过透视镜锁定了隐形中的 ${target.label}！`);
  }
  if (consumeItem(target, 'kevlar_coat')) {
    summaryLines.push(`${shooter.label} 击中了 ${target.label}，但对方的🧥防弹大衣挡下了这发子弹并破损！`);
    return { killed: false };
  }
  if (consumeItem(target, 'undying_totem')) {
    summaryLines.push(`${shooter.label} 致命一击命中 ${target.label}，对方的🗿不死图腾瞬间碎裂，死里逃生！`);
    return { killed: false };
  }
  target.alive = false;
  target.eliminatedDay = game.day;
  target.eliminatedBy = shooter.seatId;
  shooter.kills += 1;
  summaryLines.push(`💥 ${shooter.label} 一枪淘汰了 ${target.label}！`);
  return { killed: true };
}

function resolveDuelPhase(game) {
  const aliveStart = getAliveSeats(game);
  const moves = game.pendingActions?.duelMoves || {};

  // Reset per-day active status effects.
  for (const seat of aliveStart) {
    seat.statusEffects = { invisible: false, spyglass: false, firstStrike: false };
  }

  // 1. Public declarations & active item usage.
  const itemLines = [];
  for (const seat of aliveStart) {
    const move = moves[seat.seatId] || { action: 'hold', targetSeatId: '', useItems: [], speech: '', thought: '' };
    if (move.speech) {
      appendEvent(game, 'speech', move.speech, {
        seatId: seat.seatId,
        seatNumber: seat.seatNumber,
        voice: seat.voice,
        thought: move.thought || '',
      });
    }
    for (const itemId of move.useItems || []) {
      if (!consumeItem(seat, itemId)) continue;
      if (itemId === 'invisibility_potion') {
        seat.statusEffects.invisible = true;
        itemLines.push(`${seat.label} 饮下了🧪隐形药水，身影消失在木屋阴影中`);
      } else if (itemId === 'spyglass') {
        seat.statusEffects.spyglass = true;
        itemLines.push(`${seat.label} 举起了🔭透视单筒镜`);
      } else if (itemId === 'golden_watch') {
        seat.statusEffects.firstStrike = true;
        itemLines.push(`${seat.label} 按下了⏱️金怀表，抢占先手`);
      }
    }
  }
  if (itemLines.length > 0) {
    appendEvent(game, 'item_use', itemLines.join('；') + '。', { voice: MODERATOR_VOICE });
  }

  // 2. First-strike group (Golden Watch) fires first.
  const shotLines = [];
  const firstStrikers = aliveStart.filter((s) => s.statusEffects.firstStrike && moves[s.seatId]?.action === 'shoot');
  for (const shooter of firstStrikers) {
    if (!shooter.alive || shooter.ammo <= 0) continue;
    const target = game.seats.find((s) => s.seatId === moves[shooter.seatId]?.targetSeatId);
    if (!target || !target.alive) continue;
    resolveShot(game, shooter, target, shooter.statusEffects.spyglass, shotLines);
  }

  // 3. Regular simultaneous shots among remaining alive shooters.
  const regularShooters = aliveStart.filter((s) => (
    s.alive && !s.statusEffects.firstStrike && moves[s.seatId]?.action === 'shoot' && s.ammo > 0
  ));
  // Snapshot targets alive at start of regular volley so mutual kills can happen simultaneously.
  const aliveBeforeRegular = new Set(getAliveSeats(game).map((s) => s.seatId));
  for (const shooter of regularShooters) {
    const target = game.seats.find((s) => s.seatId === moves[shooter.seatId]?.targetSeatId);
    if (!target || !aliveBeforeRegular.has(target.seatId)) continue;
    if (!target.alive) {
      // Already felled by an earlier shot in this same volley; still spends the bullet.
      shooter.ammo = 0;
      shooter.shotsFired += 1;
      shotLines.push(`${shooter.label} 也向已倒下的 ${target.label} 补了一枪。`);
      continue;
    }
    resolveShot(game, shooter, target, shooter.statusEffects.spyglass, shotLines);
  }

  if (shotLines.length === 0) {
    appendEvent(
      game,
      'duel_result',
      `第${game.day}天木屋一片寂静，无人扣动扳机（未使用的子弹将在明早作废，不叠加）。`,
      { voice: MODERATOR_VOICE },
    );
  } else {
    appendEvent(game, 'duel_result', `第${game.day}天枪战结算：${shotLines.join(' ')}`, { voice: MODERATOR_VOICE });
  }

  game.pendingActions.duelMoves = {};

  // 4. Victory check.
  const survivors = getAliveSeats(game);
  if (survivors.length === 1) {
    game.phase = CABIN_PHASES.FINISHED;
    game.winnerSeatId = survivors[0].seatId;
    game.winnerType = 'survivor';
    appendEvent(
      game,
      'winner',
      `🏆 第${game.day}天终局！${survivors[0].label} 成为山顶小木屋唯一的幸存者（击倒 ${survivors[0].kills} 人，剩余 ${survivors[0].gold} 金币）！`,
      { voice: MODERATOR_VOICE, seatId: survivors[0].seatId },
    );
  } else if (survivors.length === 0) {
    game.phase = CABIN_PHASES.FINISHED;
    game.winnerSeatId = null;
    game.winnerType = 'draw';
    appendEvent(game, 'winner', `❄️ 第${game.day}天终局！最后众人同归于尽，山顶小木屋无人生还。`, { voice: MODERATOR_VOICE });
  } else if (game.day >= MAX_DAYS) {
    const ranked = [...survivors].sort((a, b) => (b.kills - a.kills) || (b.gold - a.gold));
    game.phase = CABIN_PHASES.FINISHED;
    game.winnerSeatId = ranked[0].seatId;
    game.winnerType = 'survivor';
    appendEvent(
      game,
      'winner',
      `☀️ 第${game.day}天暴风雪停歇！救援抵达，综合战绩第一的 ${ranked[0].label} 胜出！`,
      { voice: MODERATOR_VOICE, seatId: ranked[0].seatId },
    );
  } else {
    // 5. Advance to next morning: refresh every survivor's gun to EXACTLY 1 bullet (non-stacking).
    game.day += 1;
    game.week = weekOfDay(game.day);
    game.round = game.day;
    const auctionToday = isAuctionDay(game.day);
    for (const seat of survivors) {
      seat.ammo = 1; // Non-stacking daily bullet refresh.
      seat.gold += DAILY_SURVIVAL_GOLD + (auctionToday ? WEEKLY_STIPEND_GOLD : 0);
      seat.statusEffects = { invisible: false, spyglass: false, firstStrike: false };
    }
    if (auctionToday) {
      game.phase = CABIN_PHASES.AUCTION;
      game.currentAuction = {
        week: game.week,
        day: game.day,
        lots: pickAuctionLots(game),
        resolved: false,
      };
      const lotSummary = game.currentAuction.lots.map((l) => `${l.icon}${l.name}(底价${l.basePrice})`).join('、');
      appendEvent(
        game,
        'moderator',
        `第${game.week}周 · 第${game.day}天清晨：幸存者子弹刷新为1发（不叠加），发放周补给+${DAILY_SURVIVAL_GOLD + WEEKLY_STIPEND_GOLD}金币。每周拍卖会开启：${lotSummary}！`,
        { voice: MODERATOR_VOICE },
      );
    } else {
      game.phase = CABIN_PHASES.DUEL;
      game.currentAuction = null;
      appendEvent(
        game,
        'moderator',
        `第${game.week}周 · 第${game.day}天清晨：所有幸存者左轮刷新为1发子弹（昨日未用不叠加），存活奖励+${DAILY_SURVIVAL_GOLD}金币。距下次拍卖还有${daysUntilNextAuction(game.day)}天。`,
        { voice: MODERATOR_VOICE },
      );
    }
  }

  game.revision += 1;
  game.updatedAt = new Date().toISOString();
}

function generateRuleBotAction(game, seatId) {
  return promptHelpers.generateRuleBotAction(game, seatId, { getAliveSeats, nextSeededInt, CABIN_PHASES });
}

function buildAgentTurnPrompt(game, seatId, opts = {}) {
  return promptHelpers.buildAgentTurnPrompt(game, seatId, { ...opts, getAliveSeats, daysUntilNextAuction, CABIN_PHASES });
}

function parseAgentTurnOutput(raw, game) {
  return promptHelpers.parseAgentTurnOutput(raw, game, { CABIN_PHASES });
}

function applySpectatorAction(game, input = {}) {
  const type = String(input.type || '').trim().toLowerCase();
  if (type === 'set_paused') {
    if (typeof input.paused !== 'boolean') return { ok: false, code: 'INVALID_ACTION', error: 'paused must be a boolean.' };
    game.paused = input.paused;
    game.revision += 1;
    game.updatedAt = new Date().toISOString();
    return { ok: true, game };
  }
  return { ok: false, code: 'UNSUPPORTED_ACTION', error: '仅支持观战控制操作（set_paused）。' };
}

function projectGameSummary(game) {
  const aliveCount = getAliveSeats(game).length;
  return {
    gameId: game.gameId,
    gameType: 'cabin_auction',
    gameNumber: game.gameNumber,
    title: game.title,
    phase: game.phase,
    day: game.day,
    week: game.week,
    round: game.day,
    seatCount: game.seatCount,
    aliveCount,
    playMode: 'spectate',
    paused: Boolean(game.paused),
    winner: game.winnerSeatId || game.winnerType || null,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
  };
}

function projectGameView(game, { viewMode = 'blind' } = {}) {
  const showGod = viewMode === 'god' || game.phase === CABIN_PHASES.FINISHED;
  return {
    gameId: game.gameId,
    gameType: 'cabin_auction',
    gameNumber: game.gameNumber,
    title: game.title,
    playMode: 'spectate',
    canToggleGodView: true,
    phase: game.phase,
    day: game.day,
    week: game.week,
    round: game.day,
    daysUntilNextAuction: daysUntilNextAuction(game.day),
    auctionPeriodDays: AUCTION_PERIOD_DAYS,
    paused: Boolean(game.paused),
    revision: game.revision,
    seatCount: game.seatCount,
    aliveCount: getAliveSeats(game).length,
    winnerSeatId: game.winnerSeatId,
    winnerType: game.winnerType,
    itemCatalog: CABIN_ITEMS,
    currentAuction: game.currentAuction ? structuredClone(game.currentAuction) : null,
    auctionHistory: (game.auctionHistory || []).slice(-6),
    seats: game.seats.map((s) => ({
      seatId: s.seatId,
      seatNumber: s.seatNumber,
      codename: s.codename,
      label: s.label,
      displayName: s.displayName,
      personaName: s.personaName,
      hostId: s.hostId,
      hostDisplayName: s.hostDisplayName,
      adapterType: s.adapterType,
      model: s.model,
      voice: s.voice,
      alive: s.alive,
      eliminatedDay: s.eliminatedDay,
      eliminatedBy: s.eliminatedBy,
      gold: s.gold,
      ammo: s.ammo,
      items: [...s.items],
      kills: s.kills,
      shotsFired: s.shotsFired,
      statusEffects: { ...s.statusEffects },
    })),
    events: game.events.map((e) => ({
      id: e.id,
      sequence: e.sequence,
      kind: e.kind,
      day: e.day,
      week: e.week,
      phase: e.phase,
      seatId: e.seatId || '',
      seatNumber: e.seatNumber || 0,
      voice: e.voice || '',
      text: e.text,
      ...(showGod && e.thought ? { thought: e.thought } : {}),
      createdAt: e.createdAt,
    })),
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
  };
}

module.exports = {
  MIN_CABIN_SEATS,
  MAX_CABIN_SEATS,
  DEFAULT_CABIN_SEATS,
  AUCTION_PERIOD_DAYS,
  INITIAL_GOLD,
  CABIN_PHASES,
  CABIN_ITEMS,
  ITEM_BY_ID,
  isAuctionDay,
  weekOfDay,
  daysUntilNextAuction,
  createCabinAuctionGame,
  getAliveSeats,
  getPendingSeatsForCurrentPhase,
  getNextActionableSeat,
  submitAuctionBid,
  resolveAuctionPhase,
  submitDuelMove,
  resolveDuelPhase,
  generateRuleBotAction,
  buildAgentTurnPrompt,
  parseAgentTurnOutput,
  applySpectatorAction,
  projectGameSummary,
  projectGameView,
};
