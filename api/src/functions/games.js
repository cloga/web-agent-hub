'use strict';
const { compareHostCapacity, isHostExecutionHealthy } = require('../lib/hostCapacity');

const crypto = require('node:crypto');
const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
} = require('../lib/auth');
const {
  EVENT_TYPES,
  buildEnvelope,
  hostGroup,
  memberGroup,
  sanitizeId,
} = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { resolveGameCallerMember } = require('../lib/gameCallerAuth');
const { sendToGroup } = require('../lib/webPubSub');
const { mergeAgentWithHeartbeat } = require('./hosts');
const {
  ALLOWED_AZURE_VOICES,
  GAME_PERSONAS,
  GAME_PHASES,
  GAME_TYPES,
  MAX_SEAT_COUNT,
  MIN_SEAT_COUNT,
  MODERATOR_VOICE,
  advanceFromReveal,
  buildAgentTurnPrompt,
  createUndercoverGame,
  extractAgentModels,
  formatSeatLabel,
  generateRuleBotAction,
  getAliveSeats,
  getNextActionableSeat,
  getPkEligibleVoters,
  getValidVoteTargetsForSeat,
  normalizeUndercoverCount,
  parseAgentTurnOutput,
  submitSpectatorGuess,
  submitSpeech,
  submitVote,
  switchHumanToSpectate,
  takeOverSeatAsHuman,
  syncSeatEffectiveModel,
} = require('../lib/gameEngine');
const { getGameEngine, projectGameSummary, projectGameView } = require('../lib/gameRegistry');
const werewolf = require('../lib/gameWerewolf');
const { handleWerewolfReview, REVIEW_SEAT_ID } = require('../lib/gameWerewolfReview');
const sandbox = require('../lib/gameSandboxRpg');
const cabinAuction = require('../lib/gameCabinAuction');
const { handleCabinAuctionAction, handleCabinAuctionStep } = require('../lib/gameCabinAuctionStep');

const DEFAULT_AGENT_TURN_TIMEOUT_MS = 40000;
const MIN_AGENT_TURN_TIMEOUT_MS = 3000;
const MAX_AGENT_TURN_TIMEOUT_MS = 60000;
const MAX_RETAINED_FINISHED_GAMES = 10;
const ALLOWED_AZURE_VOICE_SET = new Set(ALLOWED_AZURE_VOICES);

// Per-game write serialization queue to prevent concurrent handleAgentReply overwrites
const gameWriteQueues = new Map();

function withGameWriteLock(gameId, fn) {
  const key = sanitizeId(gameId) || 'default';
  const prev = gameWriteQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const cleanup = next.catch(() => {}).finally(() => {
    if (gameWriteQueues.get(key) === cleanup) {
      gameWriteQueues.delete(key);
    }
  });
  gameWriteQueues.set(key, cleanup);
  return next;
}

function isAzureTtsConfigured(env = process.env) {
  return Boolean(String(env.HUB_AZURE_SPEECH_KEY || '').trim());
}

function escapeXmlForSsml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildAzureTtsSsml({ text, voice = MODERATOR_VOICE, rate = '+5%' }) {
  const safeVoice = ALLOWED_AZURE_VOICE_SET.has(voice) ? voice : MODERATOR_VOICE;
  const safeRate = /^[+-]?\d{1,2}%$/.test(String(rate || '')) ? String(rate) : '+5%';
  const escaped = escapeXmlForSsml(String(text || '').trim().slice(0, 300));
  return `<speak version="1.0" xml:lang="zh-CN"><voice name="${safeVoice}"><prosody rate="${safeRate}">${escaped}</prosody></voice></speak>`;
}

// In-process waiters for instant resolution when host replies to /api/games/{gameId}/agent-reply
const gameTurnWaiters = new Map(); // turnId -> { waiters?: Set<fn>, resolved?: boolean, payload?: any }

function notifyGameTurnWaiter(turnId, replyPayload) {
  const entry = gameTurnWaiters.get(turnId);
  const waiters = entry?.waiters ? [...entry.waiters] : [];
  gameTurnWaiters.set(turnId, { resolved: true, payload: replyPayload });
  setTimeout(() => {
    const cur = gameTurnWaiters.get(turnId);
    if (cur && cur.resolved && cur.payload === replyPayload) gameTurnWaiters.delete(turnId);
  }, 60000).unref?.();
  for (const fn of waiters) {
    try { fn(replyPayload); } catch {}
  }
  return waiters.length > 0;
}

async function waitForGameTurnReply(store, gameId, turnId, timeoutMs) {
  const existing = gameTurnWaiters.get(turnId);
  if (existing && existing.resolved) return existing.payload;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poller);
      const cur = gameTurnWaiters.get(turnId);
      if (cur?.waiters) {
        cur.waiters.delete(finish);
        if (cur.waiters.size === 0) gameTurnWaiters.delete(turnId);
      }
      resolve(val);
    };

    const cur = gameTurnWaiters.get(turnId);
    if (cur?.waiters) cur.waiters.add(finish);
    else gameTurnWaiters.set(turnId, { waiters: new Set([finish]) });

    // Poll store in case reply hit another Azure Functions worker instance
    const poller = setInterval(async () => {
      try {
        const latest = await store.getGame(gameId);
        const byMap = latest && latest.agentReplies && latest.agentReplies[turnId];
        if (byMap && byMap.turnId === turnId) {
          finish(byMap);
          return;
        }
        if (latest && latest.lastAgentReply && latest.lastAgentReply.turnId === turnId) {
          finish(latest.lastAgentReply);
        }
      } catch {}
    }, 900);
    if (typeof poller.unref === 'function') poller.unref();

    const timer = setTimeout(() => finish(null), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function normalizeAgentModels(merged) {
  if (!merged) return [];
  const sources = [
    ...(Array.isArray(merged.availableModels) ? merged.availableModels : []),
    ...(Array.isArray(merged.models) ? merged.models : []),
  ];
  const seen = new Set();
  const out = [];
  for (const item of sources) {
    const id = String(
      item && typeof item === 'object' ? (item.id || item.name || '') : (item || ''),
    ).trim().slice(0, 80);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

async function loadAccessibleAgentsForMember(store, member) {
  const [nodes, heartbeats] = await Promise.all([
    store.listAgentNodes(),
    store.listHosts(),
  ]);
  const hbMap = new Map((heartbeats || []).map((h) => [sanitizeId(h.hostId), h]));
  const nodeMap = new Map((nodes || []).map((n) => [sanitizeId(n.agentId), n]));
  const allIds = new Set([...nodeMap.keys(), ...hbMap.keys()]);
  const now = Date.now();
  const agents = [];
  for (const id of allIds) {
    const node = nodeMap.get(id) || null;
    if (!canMemberAccessAgentNode(member, id, node)) continue;
    const merged = mergeAgentWithHeartbeat(node, hbMap.get(id) || null, now, member);
    const models = normalizeAgentModels(merged);
    const defaultModel = String(merged.defaultModel || '').trim().slice(0, 80) || models[0] || '';
    agents.push({
      hostId: merged.hostId,
      displayName: merged.displayName,
      adapterType: merged.adapterType,
      online: Boolean(merged.online),
      busy: merged.busy,
      activeTurnsCount: merged.activeTurnsCount,
      capabilities: merged.capabilities,
      controlPlane: merged.controlPlane,
      defaultModel,
      availableModels: models,
      models,
    });
  }
  agents.sort((a, b) => Number(b.online) - Number(a.online) || String(a.displayName).localeCompare(String(b.displayName)));
  return agents;
}

function canMemberAccessGame(member, game) {
  if (!member || !game) return false;
  return member.role === 'owner' || sanitizeId(game.memberId) === sanitizeId(member.memberId);
}

async function pruneFinishedGamesForMember(store, member, gameType, maxKeep = MAX_RETAINED_FINISHED_GAMES) {
  if (!store || !member) return [];
  const keep = Math.max(0, Number.isFinite(Number(maxKeep)) ? Math.floor(Number(maxKeep)) : MAX_RETAINED_FINISHED_GAMES);
  let games = [];
  try {
    games = await store.listGamesForMember(member.memberId, {
      includeAll: member.role === 'owner',
      gameType: String(gameType || '').trim().toLowerCase(),
      limit: 100,
    });
  } catch {
    return [];
  }
  const finished = (Array.isArray(games) ? games : [])
    .filter((g) => g && g.phase === GAME_PHASES.FINISHED && canMemberAccessGame(member, g))
    .sort((a, b) => {
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      return tb - ta;
    });
  if (finished.length <= keep) return [];
  const deletedIds = [];
  for (const g of finished.slice(keep)) {
    if (!g || !g.gameId) continue;
    try {
      await store.deleteGame(g.gameId);
      deletedIds.push(g.gameId);
    } catch {
      // Silent cleanup: single delete failure must not break main flow
    }
  }
  return deletedIds;
}

async function handleListGames(request) {
  const store = getStore();
  const caller = await resolveGameCallerMember(request, store);
  const member = caller?.member;
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const url = new URL(request.url || 'http://localhost/', 'http://localhost');
  const gameType = String(url.searchParams.get('gameType') || '').trim().toLowerCase();
  const [games, agents] = await Promise.all([
    store.listGamesForMember(member.memberId, {
      includeAll: member.role === 'owner',
      gameType,
      limit: 50,
    }),
    loadAccessibleAgentsForMember(store, member),
  ]);

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      games: games.map(projectGameSummary),
      agents,
      personas: GAME_PERSONAS,
      ttsEnabled: isAzureTtsConfigured(),
      sandboxTemplates: sandbox.SANDBOX_TEMPLATES,
      catalog: [
        {
          gameType: GAME_TYPES.UNDERCOVER,
          name: '谁是卧底',
          tagline: '3–8 人社交推理 · 轮流描述 + 密封投票 + 盲猜/上帝复盘',
          minSeats: MIN_SEAT_COUNT,
          maxSeats: MAX_SEAT_COUNT,
          available: true,
        },
        {
          gameType: 'werewolf',
          name: '狼人杀',
          tagline: '9 人标准局 · 3 狼 3 民 + 预言家、女巫、猎人 · 屠边制',
          minSeats: 9,
          maxSeats: 9,
          available: true,
        },
        { gameType: 'sandbox_rpg', name: '角色扮演沙盒', tagline: '2–6 位 AI 角色 · 导演上帝视角 · 世界事件与私密耳语', minSeats: 2, maxSeats: 6, available: true },
        { gameType: 'cabin_auction', name: '山顶木屋拍卖', tagline: '4–6 位 AI 全自动 · 每周拍卖稀缺道具 · 每日一枪不叠加 · 幸存者胜', minSeats: 4, maxSeats: 6, available: true },
      ],
    },
  };
}

async function handleCreateGame(request) {
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };
  const store = getStore();
  const member = (await resolveGameCallerMember(request, store, { sessionIdHint: body.sessionId || '' }))?.member;
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const gameType = String(body.gameType || GAME_TYPES.UNDERCOVER).trim().toLowerCase();
  if (!getGameEngine(gameType)) {
    return { status: 400, jsonBody: { error: 'Unsupported gameType.' } };
  }

  const [existingGames, agents] = await Promise.all([
    store.listGamesForMember(member.memberId, {
      includeAll: member.role === 'owner',
      gameType,
      limit: 100,
    }),
    loadAccessibleAgentsForMember(store, member),
  ]);

  const maxNumber = existingGames.reduce((acc, g) => Math.max(acc, Number(g.gameNumber || 0)), 0);
  if (gameType === 'cabin_auction') {
    const game = cabinAuction.createCabinAuctionGame({ ...body, gameId: undefined, gameNumber: maxNumber + 1, memberId: member.memberId, availableAgents: agents });
    await store.saveGame(game); await pruneFinishedGamesForMember(store, member, gameType);
    return gameResponse(game, member, body.viewMode, 201);
  }
  if (gameType === 'sandbox_rpg') {
    let game;
    try { game = sandbox.createSandboxGame({ ...body, gameId: undefined, gameNumber: maxNumber + 1, memberId: member.memberId, availableAgents: agents }); }
    catch (error) { return { status: 400, jsonBody: { error: error.message } }; }
    await store.saveGame(game); return gameResponse(game, member, body.viewMode, 201);
  }
  if (gameType === 'werewolf') {
    if (body.humanSeatId && !/^seat_[1-9]$/.test(body.humanSeatId)) {
      return { status: 400, jsonBody: { error: 'Invalid humanSeatId.' } };
    }
    const game = werewolf.createWerewolfGame({
      gameNumber: maxNumber + 1, memberId: member.memberId,
      memberDisplayName: member.displayName || member.memberId,
      playMode: body.playMode, humanSeatId: body.humanSeatId,
      lineupMode: body.lineupMode, customSeats: Array.isArray(body.customSeats) ? body.customSeats : [],
      availableAgents: agents,
    });
    await store.saveGame(game);
    await pruneFinishedGamesForMember(store, member, gameType);
    return gameResponse(game, member, game.humanSeatId ? 'auto' : body.viewMode, 201);
  }
  const excludeWords = existingGames.slice(0, 6).flatMap((g) => (
    g && g.wordPair ? [g.wordPair.civilianWord, g.wordPair.undercoverWord] : []
  )).filter(Boolean);

  let playMode = body.playMode === 'spectate' ? 'spectate' : 'play';
  let seatCount = Math.max(MIN_SEAT_COUNT, Math.min(MAX_SEAT_COUNT, Number(body.seatCount) || 4));
  let undercoverCount = normalizeUndercoverCount(seatCount, body.undercoverCount);
  let lineupMode = body.lineupMode === 'custom' ? 'custom' : 'random';
  let customSeats = Array.isArray(body.customSeats) ? body.customSeats : [];

  // Optional rematch: reuse same AI lineup with freshly randomized words & undercover seat.
  // If real online Agents are available, automatically upgrade any legacy rule-bot or offline seats.
  const rematchFromGameId = sanitizeId(body.rematchFromGameId || '');
  if (rematchFromGameId) {
    const prev = await store.getGame(rematchFromGameId);
    if (prev && canMemberAccessGame(member, prev)) {
      playMode = prev.playMode === 'spectate' ? 'spectate' : 'play';
      seatCount = Math.max(MIN_SEAT_COUNT, Math.min(MAX_SEAT_COUNT, Number(prev.seatCount) || 4));
      undercoverCount = normalizeUndercoverCount(seatCount, prev.undercoverCount);
      lineupMode = 'custom';
      const onlineAgents = (Array.isArray(agents) ? agents : [])
        .filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
      const onlineHostIds = new Set(onlineAgents.map((a) => sanitizeId(a.hostId)));
      customSeats = (prev.seats || [])
        .filter((s) => s && s.kind === 'ai')
        .map((s) => {
          const prevHostId = sanitizeId(s.hostId || '');
          const shouldUpgrade = onlineAgents.length > 0
            && (!prevHostId || prevHostId === 'rule-bot' || !onlineHostIds.has(prevHostId));
          if (shouldUpgrade) {
            return {
              hostId: '',
              model: '',
              persona: s.persona || '',
            };
          }
          return {
            hostId: prevHostId || 'rule-bot',
            model: s.model === 'rule-bot' ? '' : (s.model || ''),
            persona: s.persona || '',
          };
        });
      if (prev.wordPair) {
        excludeWords.push(prev.wordPair.civilianWord, prev.wordPair.undercoverWord);
      }
    }
  }

  const rawWordMode = String(body.wordMode || '').trim().toLowerCase();
  const wordMode = rawWordMode === 'custom' ? 'custom' : 'random';
  const rawCustomPair = body.customWordPair && typeof body.customWordPair === 'object'
    ? body.customWordPair
    : null;
  const rawCivilianWord = rawCustomPair && rawCustomPair.civilianWord !== undefined
    ? rawCustomPair.civilianWord
    : body.civilianWord;
  const rawUndercoverWord = rawCustomPair && rawCustomPair.undercoverWord !== undefined
    ? rawCustomPair.undercoverWord
    : body.undercoverWord;
  const rawCategory = rawCustomPair && rawCustomPair.category !== undefined
    ? rawCustomPair.category
    : body.category;
  const wantsCustomWords = wordMode === 'custom'
    || Boolean(rawCustomPair && (rawCustomPair.civilianWord || rawCustomPair.undercoverWord))
    || Boolean(body.civilianWord || body.undercoverWord);

  let resolvedWordPair = null;
  if (wantsCustomWords) {
    if (playMode !== 'spectate') {
      return {
        status: 400,
        jsonBody: {
          error: '仅「全 Agent 竞赛（观战）」模式支持用户指定词对，避免剧透底牌。',
          code: 'CUSTOM_WORD_SPECTATE_ONLY',
        },
      };
    }
    const civilianWord = String(rawCivilianWord ?? '').trim();
    const undercoverWord = String(rawUndercoverWord ?? '').trim();
    const normalizedCiv = civilianWord.replace(/\s+/g, '').toLowerCase();
    const normalizedSpy = undercoverWord.replace(/\s+/g, '').toLowerCase();
    if (
      civilianWord.length < 1
      || civilianWord.length > 24
      || undercoverWord.length < 1
      || undercoverWord.length > 24
      || normalizedCiv === normalizedSpy
    ) {
      return {
        status: 400,
        jsonBody: {
          error: '请输入 1~24 字的平民词与卧底词，且两个词不能相同。',
          code: 'INVALID_CUSTOM_WORDS',
        },
      };
    }
    const cleanCategory = String(rawCategory ?? '').trim().slice(0, 24);
    resolvedWordPair = {
      category: cleanCategory || '自定义',
      civilianWord,
      undercoverWord,
      isCustom: true,
      clues: { civilian: [], undercover: [] },
    };
  }

  const game = createUndercoverGame({
    gameNumber: maxNumber + 1,
    memberId: member.memberId,
    memberDisplayName: member.displayName || member.memberId,
    playMode,
    seatCount,
    undercoverCount,
    lineupMode,
    customSeats,
    availableAgents: agents,
    wordPair: resolvedWordPair,
    excludeWords,
  });

  await store.saveGame(game);
  await pruneFinishedGamesForMember(store, member, game.gameType || GAME_TYPES.UNDERCOVER);
  const viewMode = playMode === 'spectate' ? 'blind' : 'auto';
  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }),
    },
  };
}

async function handleGetGame(request) {
  const gameId = sanitizeId(request.params && request.params.gameId);
  if (!gameId) return { status: 400, jsonBody: { error: 'Missing gameId' } };
  const store = getStore();
  const member = (await resolveGameCallerMember(request, store, { gameId, allowDeviceGameGrant: true }))?.member;
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const game = await store.getGame(gameId);
  if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };
  if (!canMemberAccessGame(member, game)) return { status: 403, jsonBody: { error: 'Forbidden' } };

  const url = new URL(request.url || 'http://localhost/', 'http://localhost');
  const viewMode = String(url.searchParams.get('viewMode') || url.searchParams.get('view') || 'auto').trim().toLowerCase();
  if (isWerewolfGodForbidden(game, viewMode)) return godForbidden();

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      game: projectGameView(game, { viewerMemberId: member.memberId, viewMode, isDirector: canMemberAccessGame(member, game) }),
      ttsEnabled: isAzureTtsConfigured(),
    },
  };
}

async function handleGameAction(request) {
  const gameId = sanitizeId(request.params && request.params.gameId);
  if (!gameId) return { status: 400, jsonBody: { error: 'Missing gameId' } };
  let body = {};
  try { body = await request.json(); } catch { return { status: 400, jsonBody: { error: 'Invalid JSON body.' } }; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };
  const store = getStore();
  const member = (await resolveGameCallerMember(request, store, { gameId, sessionIdHint: body.sessionId || '', allowDeviceGameGrant: true }))?.member;
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const game = await store.getGame(gameId);
  if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };
  if (!canMemberAccessGame(member, game)) return { status: 403, jsonBody: { error: 'Forbidden' } };

  if (game.gameType === 'werewolf') return handleWerewolfAction(store, gameId, member, body);
  if (game.gameType === 'cabin_auction') return handleCabinAuctionAction({ store, gameId, member, body, saveGameWithNotify: saveWerewolf, gameResponse, withLock: werewolfWrite });
  if (game.gameType === 'sandbox_rpg') {
    return werewolfWrite(gameId, async () => {
      const latest = await store.getGame(gameId);
      if (!latest) return { status: 404, jsonBody: { error: 'Game not found' } };
      if (!canMemberAccessGame(member, latest)) return { status: 403, jsonBody: { error: 'Forbidden' } };
      const result = sandbox.applyDirectorAction(latest, body);
      if (!result.ok) return { status: 400, jsonBody: { code: result.code, error: result.error } };
      await saveWerewolf(store, latest);
      return gameResponse(latest, member, body.viewMode);
    });
  }
  const actionType = String(body.type || '').trim().toLowerCase();
  const viewMode = String(body.viewMode || 'auto').trim().toLowerCase();
  const prevPhase = game.phase;
  const humanSeat = game.seats.find((s) => s.kind === 'human') || null;
  let result = { ok: false, code: 'UNKNOWN_ACTION', error: '不支持的操作类型。' };

  if (actionType === 'speak') {
    if (!humanSeat) return { status: 400, jsonBody: { error: '本局没有人类玩家座位。' } };
    result = submitSpeech(game, humanSeat.seatId, {
      text: body.text,
      source: 'human',
    });
  } else if (actionType === 'vote') {
    if (!humanSeat) return { status: 400, jsonBody: { error: '本局没有人类玩家座位。' } };
    result = submitVote(game, humanSeat.seatId, {
      targetSeatId: sanitizeId(body.targetSeatId),
      source: 'human',
    });
  } else if (actionType === 'guess') {
    if (game.playMode === 'play' && humanSeat) {
      return { status: 400, jsonBody: { error: '参赛玩家不能提交观众竞猜。' } };
    }
    result = submitSpectatorGuess(game, member.memberId, sanitizeId(body.targetSeatId));
  } else if (actionType === 'next_round') {
    result = advanceFromReveal(game);
  } else if (actionType === 'switch_to_spectate') {
    const agents = await loadAccessibleAgentsForMember(store, member);
    result = switchHumanToSpectate(game, { availableAgents: agents });
  } else if (actionType === 'take_over_seat') {
    result = takeOverSeatAsHuman(game, {
      seatId: sanitizeId(body.seatId || ''),
      memberDisplayName: member.displayName || member.memberId,
    });
  } else if (actionType === 'set_paused') {
    game.paused = Boolean(body.paused);
    game.updatedAt = new Date().toISOString();
    result = { ok: true, game };
  }

  if (!result.ok) {
    return { status: 400, jsonBody: { error: result.error, code: result.code } };
  }

  await store.saveGame(game);
  if (prevPhase !== GAME_PHASES.FINISHED && game.phase === GAME_PHASES.FINISHED) {
    await pruneFinishedGamesForMember(store, member, game.gameType || GAME_TYPES.UNDERCOVER);
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }),
    },
  };
}

function isWerewolfGodForbidden(game, viewMode) {
  return game.gameType === 'werewolf' && game.phase !== 'finished' && Boolean(game.humanSeatId) && viewMode === 'god';
}

function isTurnExecutionPaused(game) {
  const manualSandboxTurn = game.gameType === 'sandbox_rpg' && game.pendingTurn?.continuous === false;
  return game.paused && !manualSandboxTurn;
}

function godForbidden() {
  return { status: 403, jsonBody: { code: 'PARTICIPANT_VIEW_LOCKED', error: '参战对局已锁定视角，结束前不能切换上帝视角。' } };
}

function gameResponse(game, member, viewMode = 'auto', status = 200, extra = {}) {
  if (isWerewolfGodForbidden(game, viewMode)) return godForbidden();
  return {
    status, headers: { 'Cache-Control': 'no-store' },
    jsonBody: { game: projectGameView(game, { viewerMemberId: member.memberId, viewMode, isDirector: canMemberAccessGame(member, game) }), ...extra },
  };
}

async function werewolfWrite(gameId, fn) {
  try {
    return await withGameWriteLock(gameId, fn);
  } catch (error) {
    if (error.code !== 'GAME_CONFLICT') throw error;
    return { status: 409, jsonBody: { code: 'STALE_TURN', error: error.message } };
  }
}

async function saveWerewolf(store, game) {
  await store.saveGame(game);
  // Notifications contain no game state. Each viewer must re-fetch a projected view.
  try {
    const notification = await sendToGroup({
      group: memberGroup(game.memberId),
      message: buildEnvelope('game.changed', { gameId: game.gameId, revision: game.revision }),
    });
    if (!notification.sent && notification.reason !== 'pubsub_not_configured') {
      console.warn('[games] game.changed delivery failed', game.gameId, notification.status || notification.reason);
    }
  } catch (error) {
    console.warn('[games] game.changed delivery failed after game persisted', game.gameId, error.message);
  }
}

async function handleWerewolfAction(store, gameId, member, body) {
  return werewolfWrite(gameId, async () => {
    const game = await store.getGame(gameId);
    if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };
    if (isWerewolfGodForbidden(game, body.viewMode)) return godForbidden();
    const action = body.action || body.type;
    if (action === 'set_paused' || action === 'stop') {
      game.paused = action === 'stop' || Boolean(body.paused);
      game.pendingTurn = null;
      game.revision += 1;
    } else {
      if (member.memberId !== game.participantMemberId || !game.humanSeatId || (body.seatId && body.seatId !== game.humanSeatId)) {
        return { status: 403, jsonBody: { code: 'PARTICIPANT_REQUIRED', error: 'Only the locked human participant may act for their own seat.' } };
      }
      if (!Number.isInteger(body.revision)) return { status: 400, jsonBody: { code: 'REVISION_REQUIRED', error: 'The current game revision is required.' } };
      if (game.pendingTurn) return { status: 409, jsonBody: { code: 'TURN_PENDING', error: 'An agent turn is in progress.' } };
      const result = werewolf.submitAction(game, game.humanSeatId, { ...body, action, source: 'human' });
      if (!result.ok) return { status: result.code === 'STALE_TURN' ? 409 : 400, jsonBody: { code: result.code, error: result.error } };
    }
    await saveWerewolf(store, game);
    if (game.phase === 'finished') await pruneFinishedGamesForMember(store, member, 'werewolf');
    return gameResponse(game, member, body.viewMode);
  });
}

async function handleWerewolfStep(store, gameId, member, body, { sendToGroupImpl }) {
  const timeoutMs = Math.max(MIN_AGENT_TURN_TIMEOUT_MS, Math.min(MAX_AGENT_TURN_TIMEOUT_MS, Number(body.timeoutMs) || DEFAULT_AGENT_TURN_TIMEOUT_MS));
  const claim = await werewolfWrite(gameId, async () => {
    const game = await store.getGame(gameId);
    if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };
    if (isWerewolfGodForbidden(game, body.viewMode)) return godForbidden();
    if (game.phase === 'finished') return gameResponse(game, member, body.viewMode, 200, { stepped: false });
    if (game.pendingTurn && Date.parse(game.pendingTurn.expiresAt) > Date.now()) {
      return { status: 409, jsonBody: { code: 'TURN_PENDING', error: 'An agent turn is already in progress.' } };
    }
    const seat = werewolf.getNextActionableSeat(game);
    if (!seat) {
      const result = werewolf.advanceGame(game);
      if (!result.ok) return { status: 400, jsonBody: { code: result.code, error: result.error } };
      game.paused = false;
      game.pendingTurn = null;
      await saveWerewolf(store, game);
      return gameResponse(game, member, body.viewMode, 200, { stepped: true });
    }
    const parallelTurns = werewolf.getParallelTurns(game);
    if (seat.kind === 'human' && !parallelTurns.length) return gameResponse(game, member, body.viewMode, 200, { stepped: false, waitingForHuman: true });
    game.paused = false;
    game.pendingTurn = {
      claimId: crypto.randomUUID(), seatId: seat.seatId, revision: game.revision,
      expiresAt: new Date(Date.now() + timeoutMs * 2 * Math.max(1, parallelTurns.length) + 15000).toISOString(),
    };
    await store.saveGame(game);
    return { game, seat, parallelTurns };
  });
  if (claim.status) return claim;
  const { game, seat, parallelTurns } = claim;
  const agents = await loadAccessibleAgentsForMember(store, member);
  const hostQueues = new Map();
  let results;
  try {
    const turns = parallelTurns.length ? parallelTurns : [{ seatId: seat.seatId, game }];
    const grouped = new Map();
    for (const planned of turns) {
      planned.game.pendingTurn = game.pendingTurn;
      const actor = planned.game.seats.find((s) => s.seatId === planned.seatId);
      // Resolve offline assignments before grouping so failover does not flood one host.
      if (turns.length > 1 && !agents.some((agent) => agent.online && sanitizeId(agent.hostId) === sanitizeId(actor.hostId))) {
        const host = onlineGameAgents(agents)[0];
        if (host) assignHostToSeat(planned.game, actor, host);
      }
      const key = actor.hostId || 'rule-bot';
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push({ game: planned.game, seat: actor });
    }
    const dispatched = (await Promise.all([...grouped.values()].map(async (group) => {
      const replies = [];
      for (const planned of group) {
        replies.push(await dispatchSingleSeatTurn({
          store, ...planned, member, agents, timeoutMs, sendToGroupImpl, hostQueues,
          forceRuleBot: Boolean(body.forceRuleBot),
        }));
      }
      return replies;
    }))).flat();
    // Apply in ritual order, not transport completion order.
    results = turns.map((planned) => dispatched.find((reply) => reply.seat.seatId === planned.seatId));
  } catch (error) {
    if (error.code !== 'GAME_CONFLICT') throw error;
    return { status: 409, jsonBody: { code: 'STALE_TURN', error: error.message } };
  }
  return werewolfWrite(gameId, async () => {
    const latest = await store.getGame(gameId);
    if (!latest) return { status: 404, jsonBody: { error: 'Game not found' } };
    if (latest.pendingTurn?.claimId !== game.pendingTurn.claimId || latest.revision !== game.revision) {
      return gameResponse(latest, member, body.viewMode, 200, { stepped: false });
    }
    const settled = structuredClone(latest);
    for (const turn of results) {
      syncSeatAssignment(settled, turn.seat);
      const result = werewolf.submitAction(settled, turn.seat.seatId, { ...turn.agentOutput, source: turn.usedSource });
      if (!result.ok) {
        latest.pendingTurn = null;
        latest.paused = true;
        await store.saveGame(latest);
        return { status: 400, jsonBody: { code: result.code, error: result.error } };
      }
      if (turn.fallbackReason) {
        await require('../lib/anomalyInbox').recordAnomaly(store, {
          category: 'game_fallback', source: latest.gameType || 'werewolf',
          memberId: member.memberId, message: turn.fallbackReason,
        });
        settled.channels.god_log.push({
          id: `we_${++settled.logSequence}`, round: settled.round, phase: settled.phase,
          seatId: turn.seat.seatId, text: `Safe default action: ${turn.fallbackReason}`, createdAt: new Date().toISOString(),
        });
      }
    }
    Object.assign(latest, settled);
    latest.pendingTurn = null;
    await saveWerewolf(store, latest);
    if (latest.phase === 'finished') await pruneFinishedGamesForMember(store, member, 'werewolf');
    return gameResponse(latest, member, body.viewMode, 200, {
      stepped: true, source: results[0].usedSource,
      ...(['day_vote', 'pk_vote'].includes(game.phase) ? {
        parallelVotes: results.length,
        ...(werewolf.getNextActionableSeat(latest)?.kind === 'human' ? { waitingForHuman: true } : {}),
      } : {}),
      ...(game.phase === 'night_wolf_kill' && parallelTurns.length ? { parallelNight: results.length } : {}),
    });
  });
}

async function handleSandboxStep(store, gameId, member, body, { sendToGroupImpl }) {
  if (body.continuous !== undefined && typeof body.continuous !== 'boolean') {
    return { status: 400, jsonBody: { error: 'continuous must be a boolean.' } };
  }
  const continuous = body.continuous === true;
  const timeoutMs = Math.max(MIN_AGENT_TURN_TIMEOUT_MS, Math.min(MAX_AGENT_TURN_TIMEOUT_MS, Number(body.timeoutMs) || DEFAULT_AGENT_TURN_TIMEOUT_MS));
  const claim = await werewolfWrite(gameId, async () => {
    const game = await store.getGame(gameId);
    if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };
    if (!canMemberAccessGame(member, game)) return { status: 403, jsonBody: { error: 'Forbidden' } };
    if (game.pendingTurn && Date.parse(game.pendingTurn.expiresAt) > Date.now()) {
      return { status: 409, jsonBody: { code: 'TURN_PENDING', error: 'An agent turn is already in progress.' } };
    }
    const seat = sandbox.getNextActionableSeat(game);
    const startedAt = new Date().toISOString();
    game.paused = !continuous;
    game.revision += 1;
    game.pendingTurn = { claimId: crypto.randomUUID(), seatId: seat.seatId, revision: game.revision,
      continuous, startedAt, expiresAt: new Date(Date.now() + timeoutMs * 2 + 15000).toISOString() };
    await saveWerewolf(store, game);
    return { game, seat };
  });
  if (claim.status) return claim;
  const { game, seat } = claim;
  const agents = await loadAccessibleAgentsForMember(store, member);
  let turn;
  try {
    turn = await dispatchSingleSeatTurn({ store, game, seat, member, agents, timeoutMs, sendToGroupImpl });
  } catch (error) {
    if (error.code !== 'GAME_CONFLICT') throw error;
    return { status: 409, jsonBody: { code: 'STALE_TURN', error: error.message } };
  }
  return werewolfWrite(gameId, async () => {
    const latest = await store.getGame(gameId);
    if (!latest) return { status: 404, jsonBody: { error: 'Game not found' } };
    if (latest.pendingTurn?.claimId !== game.pendingTurn.claimId || latest.revision !== game.revision) {
      return gameResponse(latest, member, body.viewMode, 200, { stepped: false });
    }
    if (!turn.ok) {
      latest.pendingTurn = null;
      latest.paused = true;
      latest.revision += 1;
      await saveWerewolf(store, latest);
      return gameResponse(latest, member, body.viewMode, 502, {
        code: turn.code, error: turn.error, stepped: false,
        seatId: seat.seatId, seatLabel: seat.name,
      });
    }
    syncSeatAssignment(latest, seat);
    const result = sandbox.submitAction(latest, seat.seatId, turn.agentOutput);
    if (!result.ok) return { status: 400, jsonBody: { code: result.code, error: result.error } };
    await saveWerewolf(store, latest);
    return gameResponse(latest, member, body.viewMode, 200, { stepped: true, source: 'agent' });
  });
}

function assignHostToSeat(game, seat, targetHost) {
  if (!seat || !targetHost) return false;
  const targetHostId = sanitizeId(targetHost.hostId);
  const models = extractAgentModels(targetHost);
  const usedCombos = new Set(
    (game.seats || [])
      .filter((s) => s && s.seatId !== seat.seatId && s.kind === 'ai' && s.hostId && s.model)
      .map((s) => `${sanitizeId(s.hostId)}:${s.model}`),
  );
  let pickedModel = '';
  if (sanitizeId(seat.hostId) === targetHostId && seat.model && seat.model !== 'rule-bot') {
    pickedModel = seat.model;
  } else if (models.length > 0) {
    const fresh = models.find((m) => !usedCombos.has(`${targetHostId}:${m}`));
    pickedModel = fresh || models[0];
  } else {
    pickedModel = String(targetHost.defaultModel || '').trim().slice(0, 80);
  }
  seat.hostId = targetHostId;
  seat.hostDisplayName = String(targetHost.displayName || targetHost.hostId).slice(0, 40);
  seat.adapterType = String(targetHost.adapterType || 'copilot-cli');
  seat.model = String(pickedModel || '').slice(0, 80);
  seat.label = formatSeatLabel(seat);
  return true;
}

function syncSeatAssignment(targetGame, sourceSeat) {
  if (!targetGame || !sourceSeat) return;
  const targetSeat = (targetGame.seats || []).find((s) => s && s.seatId === sourceSeat.seatId);
  if (!targetSeat || targetSeat.kind === 'human') return;
  targetSeat.hostId = sourceSeat.hostId;
  targetSeat.hostDisplayName = sourceSeat.hostDisplayName;
  targetSeat.adapterType = sourceSeat.adapterType;
  targetSeat.model = sourceSeat.model;
  targetSeat.label = sourceSeat.label;
}

async function persistSeatAssignment(store, gameId, seat) {
  await withGameWriteLock(gameId, async () => {
    const latest = await store.getGame(gameId);
    if (!latest) return;
    syncSeatAssignment(latest, seat);
    await store.saveGame(latest);
  });
}

function onlineGameAgents(agents) {
  return (Array.isArray(agents) ? agents : [])
    .filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot'
      && isHostExecutionHealthy(a, { requireSdk: true }))
    .sort(compareHostCapacity);
}

async function dispatchSingleSeatTurn({
  store,
  game,
  seat,
  member,
  agents,
  timeoutMs,
  forceRuleBot = false,
  sendToGroupImpl = sendToGroup,
  hostQueues,
}) {
  const engine = getGameEngine(game);
  const isWerewolf = game.gameType === 'werewolf';
  const usesTurnClaim = isWerewolf || game.gameType === 'sandbox_rpg';
  const fallback = (reason) => ({
    ok: true, seat, agentOutput: engine.generateRuleBotAction(game, seat.seatId),
    usedSource: 'rule_bot', effectiveModel: 'rule-bot', fallbackReason: reason, seatUpdated: false,
  });
  const onlineAgents = onlineGameAgents(agents);
  const isExplicitOfflineRuleBot = seat.hostId === 'rule-bot' && onlineAgents.length === 0;

  if (forceRuleBot || isExplicitOfflineRuleBot) {
    return {
      ok: true,
      seat,
      agentOutput: engine.generateRuleBotAction(game, seat.seatId),
      usedSource: 'rule_bot',
      effectiveModel: 'rule-bot',
      fallbackReason: '',
      seatUpdated: false,
    };
  }

  if (onlineAgents.length === 0) {
    if (isWerewolf) return fallback('No online agent; a safe default action was used.');
    return {
      ok: false,
      code: 'AGENT_TURN_FAILED',
      seat,
      error: `${seat.label} 绑定节点当前离线且无其他在线 Agent，已暂停对局，可点击重试`,
      seatUpdated: false,
    };
  }

  const validTargetIds = (game.phase === GAME_PHASES.VOTING || game.phase === GAME_PHASES.PK_VOTING)
    ? getValidVoteTargetsForSeat(game, seat.seatId).map((t) => t.seatId)
    : [];

  let seatUpdated = false;
  let currentHost = onlineAgents.find((a) => sanitizeId(a.hostId) === sanitizeId(seat.hostId)) || null;
  if (!currentHost) {
    currentHost = onlineAgents[0];
    assignHostToSeat(game, seat, currentHost);
    seatUpdated = true;
    if (!usesTurnClaim) await persistSeatAssignment(store, game.gameId, seat);
  }

  const sendAndAwaitOnHost = async (targetHost, retryHint = '') => {
    const promptBundle = engine.buildAgentTurnPrompt(game, seat.seatId, { retryHint });
    if (!promptBundle) {
      return { ok: false, kind: 'validation', reason: '无法构造当前回合提示词' };
    }
    const turnId = `gt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    if (usesTurnClaim) {
      const reserved = await withGameWriteLock(game.gameId, async () => {
        const latest = await store.getGame(game.gameId);
        if (!latest || latest.pendingTurn?.claimId !== game.pendingTurn?.claimId || latest.revision !== game.revision || isTurnExecutionPaused(latest)) return false;
        latest.pendingTurn.turns ||= {};
        latest.pendingTurn.turns[seat.seatId] = { turnId, hostId: sanitizeId(targetHost.hostId) };
        syncSeatAssignment(latest, seat);
        await store.saveGame(latest);
        return true;
      });
      if (!reserved) return { ok: false, kind: 'cancelled', reason: 'Turn was cancelled or superseded.' };
    }
    const dispatchRes = await sendToGroupImpl({
      group: hostGroup(targetHost.hostId),
      message: buildEnvelope(
        EVENT_TYPES.GAME_TURN,
        {
          gameId: game.gameId,
          turnId,
          seatId: seat.seatId,
          phase: game.phase,
          round: game.round,
          model: seat.model || targetHost.defaultModel || '',
          executionMode: 'no_tools',
          disableMcp: true,
          disableSkills: true,
          systemPrompt: promptBundle.systemPrompt,
          prompt: promptBundle.prompt,
          member: {
            memberId: member.memberId,
            displayName: member.displayName,
            role: member.role,
            workspaceKey: member.workspaceKey,
          },
        },
        { sessionId: `game_${game.gameId}_${seat.seatId}`, turnId, hostId: targetHost.hostId },
      ),
    }).catch(() => ({ sent: false }));

    if (!dispatchRes || !dispatchRes.sent) {
      return { ok: false, kind: 'transport', reason: '实时通道未就绪' };
    }

    const reply = await waitForGameTurnReply(store, game.gameId, turnId, timeoutMs);
    if (!reply) {
      return { ok: false, kind: 'transport', reason: '响应超时' };
    }
    if (reply.status !== 'ok' || !reply.text) {
      return {
        ok: false,
        kind: 'transport',
        reason: reply.error ? `节点返回错误（${reply.error}）` : '节点返回错误',
      };
    }

    const parsed = engine.parseAgentTurnOutput(reply.text, {
      phase: game.phase,
      validTargetIds,
      seatWord: seat.word,
      game,
      seatId: seat.seatId,
    });
    if (!parsed.ok) {
      return {
        ok: false,
        kind: 'validation',
        code: parsed.code || '',
        reason: parsed.reason || '模型输出格式异常',
      };
    }

    let effectiveModel = seat.model || targetHost.defaultModel || '';
    if (reply.effectiveModel) {
      effectiveModel = String(reply.effectiveModel).trim().slice(0, 80);
      if (syncSeatEffectiveModel(game, seat.seatId, effectiveModel)) {
        seatUpdated = true;
      }
    }
    return { ok: true, parsed, effectiveModel };
  };

  const sendAndAwait = (targetHost, retryHint = '') => {
    if (!hostQueues) return sendAndAwaitOnHost(targetHost, retryHint);
    const key = sanitizeId(targetHost.hostId);
    const pending = (hostQueues.get(key) || Promise.resolve())
      .then(() => sendAndAwaitOnHost(targetHost, retryHint));
    hostQueues.set(key, pending);
    return pending;
  };

  // Attempt 1
  let attempt = await sendAndAwait(currentHost, '');

  // Attempt 2: retry once on validation failure (same node with retryHint)
  // or failover to another healthy online node (or retry same node if only 1 online).
  if (!attempt.ok) {
    if (attempt.kind === 'validation') {
      attempt = await sendAndAwait(currentHost, attempt.reason);
    } else {
      const altHost = onlineAgents.find((a) => sanitizeId(a.hostId) !== sanitizeId(currentHost.hostId)) || null;
      if (altHost) {
        currentHost = altHost;
        assignHostToSeat(game, seat, altHost);
        seatUpdated = true;
        if (!usesTurnClaim) await persistSeatAssignment(store, game.gameId, seat);
      }
      attempt = await sendAndAwait(currentHost, '');
    }
  }

  if (attempt.ok) {
    return {
      ok: true,
      seat,
      agentOutput: attempt.parsed,
      usedSource: 'agent',
      effectiveModel: attempt.effectiveModel,
      fallbackReason: '',
      seatUpdated,
    };
  }

  if (isWerewolf) return fallback(attempt.reason || 'Agent output failed validation; a safe default action was used.');
  // Never silently fall back to rule_bot for real Agent games
  return {
    ok: false,
    code: 'AGENT_TURN_FAILED',
    seat,
    error: `${seat.label} ${attempt.reason || '响应失败'}，已暂停对局，可点击重试`,
    seatUpdated,
  };
}

async function handleStepGame(request, { sendToGroupImpl = sendToGroup } = {}) {
  const gameId = sanitizeId(request.params && request.params.gameId);
  if (!gameId) return { status: 400, jsonBody: { error: 'Missing gameId' } };
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };
  const store = getStore();
  const member = (await resolveGameCallerMember(request, store, { gameId, sessionIdHint: body.sessionId || '', allowDeviceGameGrant: true }))?.member;
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  let game = await store.getGame(gameId);
  if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };
  if (!canMemberAccessGame(member, game)) return { status: 403, jsonBody: { error: 'Forbidden' } };

  if (game.gameType === 'werewolf') return handleWerewolfStep(store, gameId, member, body, { sendToGroupImpl });
  if (game.gameType === 'sandbox_rpg') return handleSandboxStep(store, gameId, member, body, { sendToGroupImpl });
  if (game.gameType === 'cabin_auction') return handleCabinAuctionStep({ store, gameId, member, body, timeoutMs: Math.max(MIN_AGENT_TURN_TIMEOUT_MS, Math.min(MAX_AGENT_TURN_TIMEOUT_MS, Number(body.timeoutMs) || DEFAULT_AGENT_TURN_TIMEOUT_MS)), loadAgents: loadAccessibleAgentsForMember, dispatchSeatTurn: dispatchSingleSeatTurn, syncSeatAssignment, syncSeatEffectiveModel, saveGameWithNotify: saveWerewolf, pruneFinished: pruneFinishedGamesForMember, gameResponse, sendToGroupImpl, withLock: werewolfWrite });
  const viewMode = String(body.viewMode || 'auto').trim().toLowerCase();
  const requestedTimeout = Number(body.timeoutMs);
  const timeoutMs = Number.isFinite(requestedTimeout)
    ? Math.max(MIN_AGENT_TURN_TIMEOUT_MS, Math.min(MAX_AGENT_TURN_TIMEOUT_MS, requestedTimeout))
    : DEFAULT_AGENT_TURN_TIMEOUT_MS;

  if (game.phase === GAME_PHASES.FINISHED) {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }), stepped: false },
    };
  }

  if (game.phase === GAME_PHASES.REVEAL_VOTE) {
    advanceFromReveal(game);
    game.paused = false;
    await store.saveGame(game);
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }), stepped: true },
    };
  }

  const agents = await loadAccessibleAgentsForMember(store, member);

  // Voting dispatch (both normal VOTING and PK_VOTING):
  // Parallel across distinct hosts, sequential within the same host to prevent host saturation/timeouts.
  if (game.phase === GAME_PHASES.VOTING || game.phase === GAME_PHASES.PK_VOTING) {
    const isPkVoting = game.phase === GAME_PHASES.PK_VOTING;
    const activeVotes = isPkVoting
      ? ((game.pkState && game.pkState.votes) || {})
      : ((game.votes && game.votes[String(game.round)]) || {});
    const eligibleSeats = isPkVoting ? getPkEligibleVoters(game) : getAliveSeats(game);
    const pendingAiVoters = eligibleSeats.filter((s) => s.kind !== 'human' && !activeVotes[s.seatId]);
    const pendingHumanVoter = eligibleSeats.find((s) => s.kind === 'human' && !activeVotes[s.seatId]) || null;

    if (pendingAiVoters.length > 0) {
      const groupedByHost = new Map();
      for (const voterSeat of pendingAiVoters) {
        const key = sanitizeId(voterSeat.hostId || '') || 'rule-bot';
        if (!groupedByHost.has(key)) groupedByHost.set(key, []);
        groupedByHost.get(key).push(voterSeat);
      }

      const groupResults = await Promise.all(
        Array.from(groupedByHost.values()).map(async (hostSeats) => {
          const out = [];
          for (const voterSeat of hostSeats) {
            const r = await dispatchSingleSeatTurn({
              store,
              game,
              seat: voterSeat,
              member,
              agents,
              timeoutMs,
              forceRuleBot: Boolean(body.forceRuleBot),
              sendToGroupImpl,
            });
            out.push(r);
          }
          return out;
        }),
      );
      const results = groupResults.flat();

      const refreshed = await store.getGame(game.gameId);
      if (refreshed) game = refreshed;

      let firstFailure = null;
      for (const r of results) {
        if (r.seatUpdated) {
          syncSeatAssignment(game, r.seat);
        }
        if (!r.ok) {
          if (!firstFailure) firstFailure = r;
          continue;
        }
        if (r.usedSource === 'agent' && r.effectiveModel) {
          syncSeatEffectiveModel(game, r.seat.seatId, r.effectiveModel);
        }
        if (game.phase !== GAME_PHASES.VOTING && game.phase !== GAME_PHASES.PK_VOTING) break;
        submitVote(game, r.seat.seatId, {
          targetSeatId: r.agentOutput.targetSeatId,
          thought: r.agentOutput.thought,
          source: r.usedSource,
          fallbackReason: r.fallbackReason,
        });
      }

      if (firstFailure) {
        game.paused = true;
        game.pendingTurn = null;
        await store.saveGame(game);
        return {
          status: 503,
          headers: { 'Cache-Control': 'no-store' },
          jsonBody: {
            code: 'AGENT_TURN_FAILED',
            seatId: firstFailure.seat.seatId,
            seatLabel: firstFailure.seat.label,
            error: firstFailure.error,
            game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }),
          },
        };
      }

      game.paused = false;
      game.pendingTurn = null;
      await store.saveGame(game);
      if (game.phase === GAME_PHASES.FINISHED) {
        await pruneFinishedGamesForMember(store, member, game.gameType || GAME_TYPES.UNDERCOVER);
      }
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }),
          stepped: true,
          parallelVotes: results.length,
          ...(pendingHumanVoter && (game.phase === GAME_PHASES.VOTING || game.phase === GAME_PHASES.PK_VOTING)
            ? { waitingForHuman: true }
            : {}),
        },
      };
    }

    if (pendingHumanVoter) {
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }),
          stepped: false,
          waitingForHuman: true,
        },
      };
    }
  }

  const seat = getNextActionableSeat(game);
  if (!seat) {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }), stepped: false },
    };
  }

  if (seat.kind === 'human') {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }),
        stepped: false,
        waitingForHuman: true,
      },
    };
  }

  const turnRes = await dispatchSingleSeatTurn({
    store,
    game,
    seat,
    member,
    agents,
    timeoutMs,
    forceRuleBot: Boolean(body.forceRuleBot),
    sendToGroupImpl,
  });

  const refreshed = await store.getGame(game.gameId);
  if (refreshed) game = refreshed;

  if (turnRes.seatUpdated) {
    syncSeatAssignment(game, turnRes.seat);
  }

  if (!turnRes.ok) {
    game.paused = true;
    game.pendingTurn = null;
    await store.saveGame(game);
    return {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        code: 'AGENT_TURN_FAILED',
        seatId: turnRes.seat.seatId,
        seatLabel: turnRes.seat.label,
        error: turnRes.error,
        game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }),
      },
    };
  }

  const { agentOutput, usedSource, effectiveModel, fallbackReason } = turnRes;
  if (fallbackReason) await require('../lib/anomalyInbox').recordAnomaly(store, {
    category: 'game_fallback', source: game.gameType || 'undercover',
    memberId: member.memberId, message: fallbackReason,
  });
  if (usedSource === 'agent' && effectiveModel) {
    syncSeatEffectiveModel(game, seat.seatId, effectiveModel);
  }

  let applyRes;
  if (game.phase === GAME_PHASES.SPEAKING || game.phase === GAME_PHASES.PK_SPEAKING) {
    applyRes = submitSpeech(game, seat.seatId, {
      text: agentOutput.speech,
      thought: agentOutput.thought,
      source: usedSource,
      model: effectiveModel,
      fallbackReason,
    });
  } else {
    applyRes = submitVote(game, seat.seatId, {
      targetSeatId: agentOutput.targetSeatId,
      thought: agentOutput.thought,
      source: usedSource,
      fallbackReason,
    });
  }

  if (!applyRes.ok) {
    game.pendingTurn = null;
    await store.saveGame(game);
    return { status: 400, jsonBody: { error: applyRes.error, code: applyRes.code } };
  }

  game.paused = false;
  game.pendingTurn = null;
  await store.saveGame(game);
  if (game.phase === GAME_PHASES.FINISHED) {
    await pruneFinishedGamesForMember(store, member, game.gameType || GAME_TYPES.UNDERCOVER);
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      game: projectGameView(game, { viewerMemberId: member.memberId, viewMode }),
      stepped: true,
      source: usedSource,
      ...(fallbackReason ? { fallbackReason } : {}),
    },
  };
}

async function handleAgentReply(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) return { status: 401, jsonBody: { error: 'Unauthorized host' } };

  const gameId = sanitizeId(request.params && request.params.gameId);
  if (!gameId) return { status: 400, jsonBody: { error: 'Missing gameId' } };

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };

  const game = await store.getGame(gameId);
  if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };

  const turnId = sanitizeId(body.turnId || '');
  const seatId = sanitizeId(body.seatId || '');
  if (!turnId || !seatId) return { status: 400, jsonBody: { error: 'Missing turnId or seatId' } };

  // Verify this host owns the seat (or the active finished-game review turn)
  const isReviewReply = seatId === REVIEW_SEAT_ID && game.phase === 'finished'
    && game.pendingTurn?.seatId === REVIEW_SEAT_ID
    && game.pendingTurn?.hostId === sanitizeId(hostAuth.hostId);
  const seat = isReviewReply ? null : (game.seats || []).find((s) => s.seatId === seatId);
  if (!isReviewReply && (!seat || sanitizeId(seat.hostId) !== sanitizeId(hostAuth.hostId))) {
    return { status: 403, jsonBody: { error: 'Host is not assigned to this game seat.' } };
  }
  if (game.gameType === 'werewolf' || game.gameType === 'sandbox_rpg') {
    return werewolfWrite(gameId, async () => {
      const latest = await store.getGame(gameId);
      const pending = latest?.pendingTurn;
      const assigned = pending?.turns?.[seatId] || (pending?.seatId === seatId ? pending : null);
      if (!pending || assigned?.turnId !== turnId
        || assigned.hostId !== sanitizeId(hostAuth.hostId) || pending.revision !== latest.revision
        || Date.parse(pending.expiresAt) <= Date.now() || (!isReviewReply && isTurnExecutionPaused(latest)) || latest.agentReplies?.[turnId]) {
        return { status: 409, jsonBody: { code: 'STALE_TURN', error: 'Reply is not for the active assigned turn.' } };
      }
      const reply = {
        turnId, seatId, hostId: hostAuth.hostId, status: body.status === 'ok' ? 'ok' : 'error',
        text: String(body.text || '').slice(0, 4000), error: String(body.error || '').slice(0, 240),
        effectiveModel: String(body.effectiveModel || '').slice(0, 80),
      };
      latest.agentReplies ||= {};
      latest.agentReplies[turnId] = reply;
      const retainedReplies = latest.gameType === 'sandbox_rpg' ? 1 : 24;
      for (const oldId of Object.keys(latest.agentReplies).slice(0, -retainedReplies)) delete latest.agentReplies[oldId];
      if (!isReviewReply && reply.status === 'ok' && reply.effectiveModel) syncSeatEffectiveModel(latest, seatId, reply.effectiveModel);
      await store.saveGame(latest);
      notifyGameTurnWaiter(turnId, reply);
      return { status: 200, jsonBody: { ok: true } };
    });
  }

  const replyPayload = {
    turnId,
    seatId,
    hostId: hostAuth.hostId,
    status: body.status === 'ok' ? 'ok' : 'error',
    text: String(body.text || '').slice(0, 2000),
    effectiveModel: String(body.effectiveModel || '').slice(0, 80),
    error: String(body.error || '').slice(0, 240),
    receivedAt: new Date().toISOString(),
  };

  // Wake any in-process waiter immediately before storage I/O
  notifyGameTurnWaiter(turnId, replyPayload);

  // Serialize per-game persistence and re-read latest snapshot to avoid clobbering concurrent replies
  await withGameWriteLock(gameId, async () => {
    const latest = await store.getGame(gameId);
    if (!latest) return;
    if (replyPayload.status === 'ok' && replyPayload.effectiveModel) {
      syncSeatEffectiveModel(latest, seatId, replyPayload.effectiveModel);
    }
    latest.lastAgentReply = replyPayload;
    if (!latest.agentReplies || typeof latest.agentReplies !== 'object') {
      latest.agentReplies = {};
    }
    latest.agentReplies[turnId] = replyPayload;
    // Prune old cached replies to keep Table entity compact
    const replyKeys = Object.keys(latest.agentReplies);
    if (replyKeys.length > 24) {
      for (const k of replyKeys.slice(0, replyKeys.length - 24)) {
        delete latest.agentReplies[k];
      }
    }
    await store.saveGame(latest);
  });

  return {
    status: 200,
    jsonBody: { ok: true },
  };
}

async function handleGameTts(request, { fetchImpl = global.fetch, env = process.env } = {}) {
  const gameId = sanitizeId(request.params && request.params.gameId);
  if (!gameId) return { status: 400, jsonBody: { error: 'Missing gameId' } };
  const store = getStore();
  const member = (await resolveGameCallerMember(request, store, { gameId, allowDeviceGameGrant: true }))?.member;
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const speechKey = String(env.HUB_AZURE_SPEECH_KEY || '').trim();
  const speechRegion = String(env.HUB_AZURE_SPEECH_REGION || 'eastus').trim().toLowerCase();
  if (!speechKey) {
    return {
      status: 503,
      jsonBody: { error: 'Azure Speech TTS 尚未配置。', code: 'TTS_NOT_CONFIGURED' },
    };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const text = String(body.text || '').trim().slice(0, 300);
  if (!text) return { status: 400, jsonBody: { error: 'Missing text' } };

  const game = await store.getGame(gameId);
  if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };
  if (!canMemberAccessGame(member, game)) return { status: 403, jsonBody: { error: 'Forbidden' } };

  const seatId = sanitizeId(body.seatId || '');
  const seat = seatId ? (game.seats || []).find((s) => s.seatId === seatId) : null;
  const requestedVoice = String(body.voice || (seat && seat.voice) || MODERATOR_VOICE).trim();
  const ssml = buildAzureTtsSsml({
    text,
    voice: requestedVoice,
    rate: body.rate || '+5%',
  });

  if (!/^[a-z0-9-]+$/.test(speechRegion)) {
    return { status: 500, jsonBody: { error: 'Invalid Azure Speech region.' } };
  }

  const endpoint = `https://${speechRegion}.tts.speech.microsoft.com/cognitiveservices/v1`;
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': speechKey,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
        'User-Agent': 'web-agent-hub',
      },
      body: ssml,
    });
  } catch (err) {
    return {
      status: 502,
      jsonBody: { error: `Azure Speech 请求失败：${(err && err.message) || 'network error'}` },
    };
  }

  if (!res || !res.ok) {
    return {
      status: 502,
      jsonBody: { error: `Azure Speech 合成失败 (${res ? res.status : 'unknown'})` },
    };
  }

  const audioBuf = Buffer.from(await res.arrayBuffer());
  return {
    status: 200,
    headers: {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'private, max-age=3600',
    },
    body: audioBuf,
  };
}

async function handleDeleteGame(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const gameId = sanitizeId(request.params && request.params.gameId);
  if (!gameId) return { status: 400, jsonBody: { error: 'Missing gameId' } };

  const store = getStore();
  const game = await store.getGame(gameId);
  if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };
  if (!canMemberAccessGame(member, game)) return { status: 403, jsonBody: { error: 'Forbidden' } };

  await store.deleteGame(gameId);
  return { status: 200, jsonBody: { ok: true, deleted: gameId } };
}

async function handleDeleteGamesBatch(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const url = new URL(request.url || 'http://localhost/', 'http://localhost');
  const scope = String(url.searchParams.get('scope') || '').trim().toLowerCase();
  if (scope !== 'finished') {
    return {
      status: 400,
      jsonBody: {
        error: '仅支持 scope=finished 批量清空已结束对局。',
        code: 'INVALID_SCOPE',
      },
    };
  }

  const gameType = String(url.searchParams.get('gameType') || '').trim().toLowerCase();
  const store = getStore();
  const games = await store.listGamesForMember(member.memberId, {
    includeAll: member.role === 'owner',
    gameType,
    limit: 100,
  });

  const targets = (Array.isArray(games) ? games : [])
    .filter((g) => g && g.phase === GAME_PHASES.FINISHED && canMemberAccessGame(member, g));

  const deletedIds = [];
  for (const g of targets) {
    if (!g || !g.gameId) continue;
    try {
      await store.deleteGame(g.gameId);
      deletedIds.push(g.gameId);
    } catch {
      // Ignore individual delete failures and continue cleaning remaining finished games
    }
  }

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      deletedCount: deletedIds.length,
      deletedIds,
    },
  };
}

app.http('gamesList', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'games',
  handler: handleListGames,
});

app.http('gamesCreate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'games',
  handler: handleCreateGame,
});

app.http('gamesDeleteBatch', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'games',
  handler: handleDeleteGamesBatch,
});

app.http('gamesGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'games/{gameId}',
  handler: handleGetGame,
});

app.http('gamesDelete', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'games/{gameId}',
  handler: handleDeleteGame,
});

app.http('gamesAction', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'games/{gameId}/action',
  handler: handleGameAction,
});

app.http('gamesStep', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'games/{gameId}/step',
  handler: handleStepGame,
});

app.http('gamesAgentReply', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'games/{gameId}/agent-reply',
  handler: handleAgentReply,
});

async function handleHumanAction(request) {
  let body;
  try { body = await request.json(); } catch { return { status: 400, jsonBody: { error: 'Invalid JSON body.' } }; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };
  return handleGameAction({
    headers: request.headers, params: request.params, url: request.url,
    json: async () => ({ ...body, type: body.action || body.type }),
  });
}

for (const [route, type] of [['human-speak', 'speak'], ['human-vote', 'vote'], ['stop', 'stop']]) {
  app.http(`games-${route}`, {
    methods: ['POST'], authLevel: 'anonymous', route: `games/{gameId}/${route}`,
    handler: async (request) => {
      let body;
      try { body = await request.json(); } catch { body = {}; }
      return handleGameAction({
        headers: request.headers, params: request.params, url: request.url,
        json: async () => ({ ...body, action: type, type: type === 'stop' ? 'set_paused' : type, ...(type === 'stop' ? { paused: true } : {}) }),
      });
    },
  });
}

app.http('gamesHumanAction', {
  methods: ['POST'], authLevel: 'anonymous', route: 'games/{gameId}/human-action', handler: handleHumanAction,
});
app.http('gamesAdvance', {
  methods: ['POST'], authLevel: 'anonymous', route: 'games/{gameId}/advance', handler: handleStepGame,
});
app.http('gamesStart', {
  methods: ['POST'], authLevel: 'anonymous', route: 'games/{gameId}/start', handler: handleGetGame,
});

async function handleGameReview(request, { sendToGroupImpl = sendToGroup } = {}) {
  return handleWerewolfReview({
    request, store: getStore(), resolveGameCallerMember, canMemberAccessGame,
    loadAccessibleAgentsForMember, onlineGameAgents, sendToGroupImpl,
    waitForGameTurnReply, withLock: werewolfWrite, saveGameWithNotify: saveWerewolf, gameResponse,
  });
}

app.http('gamesTts', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'games/{gameId}/tts',
  handler: handleGameTts,
});

app.http('gamesReview', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'games/{gameId}/review',
  handler: handleGameReview,
});

module.exports = {
  DEFAULT_AGENT_TURN_TIMEOUT_MS,
  MAX_AGENT_TURN_TIMEOUT_MS,
  MAX_RETAINED_FINISHED_GAMES,
  pruneFinishedGamesForMember,
  notifyGameTurnWaiter,
  buildAzureTtsSsml,
  dispatchSingleSeatTurn,
  handleListGames,
  handleCreateGame,
  handleGetGame,
  handleGameAction,
  handleStepGame,
  handleAgentReply,
  handleHumanAction,
  handleGameTts,
  handleGameReview,
  handleDeleteGame,
  handleDeleteGamesBatch,
};
