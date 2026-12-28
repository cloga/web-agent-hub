import { isValidGameId } from './werewolfClient.mjs';

export const MODERATOR_VOICE = 'zh-CN-XiaochenNeural';

const CN_DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const NUM_TOKEN = '(\\d+|十[一二三四五六七八九]|[一二两三四五六七八九十])';
const SEAT_PATTERNS = [
  new RegExp(`${NUM_TOKEN}\\s*号`),
  new RegExp(`(?:投|选|查验?|验|刀|杀|毒|带走|开枪|击杀|票)\\s*${NUM_TOKEN}`),
  new RegExp(`^${NUM_TOKEN}$`),
];

export function computeSeatPanAngle(seatNumber, seatCount = 9) {
  const num = Number(seatNumber);
  const count = Math.max(1, Number(seatCount) || 9);
  if (!Number.isFinite(num) || num <= 0 || count === 1) return 0;
  const clamped = Math.min(Math.max(num, 1), count);
  return Math.round(-60 + ((clamped - 1) / (count - 1)) * 120);
}

function inferNarrationEmotion(isModerator, text) {
  if (!isModerator) return 'neutral';
  const content = String(text || '');
  if (/(?:获胜|胜利|游戏结束|好人胜|狼人胜|阵营胜|结束)/.test(content)) return 'happy';
  if (/(?:倒牌|出局|放逐|死亡|淘汰|身亡|被投出|带走)/.test(content)) return 'sad';
  if (/(?:天黑|请闭眼|夜幕|入夜|黑夜)/.test(content)) return 'thinking';
  return 'neutral';
}

function compactModelLabel(rawModel) {
  const clean = String(rawModel || '').trim().replace(/^.*\//, '');
  if (!clean) return '';
  return clean.length > 22 ? `${clean.slice(0, 21)}…` : clean;
}

export function formatWerewolfSubtitlePrefix(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.kind === 'moderator') return '[裁判] ';
  const num = Number(item.seatNumber || 0);
  const model = compactModelLabel(item.model);
  if (num > 0) {
    if (item.seatKind === 'human') return `[${num}号 · 人类] `;
    return model ? `[${num}号 · ${model}] ` : `[${num}号] `;
  }
  const author = String(item.author || '').trim();
  return author ? `[${author}] ` : '';
}

function clampHudText(raw, maxLen) {
  const clean = String(raw || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

const HUD_PHASE_LABELS = Object.freeze({
  night_wolf_chat: '狼人行动',
  night_wolf_kill: '狼人行动',
  night_seer: '预言家查验',
  night_witch: '女巫行动',
  pk_vote: 'PK投票',
  day_vote: '放逐投票',
  pk_speech: 'PK发言',
  last_words: '发表遗言',
  hunter_shoot: '猎人开枪',
  day_speech: '白天发言',
});

const HUD_HUMAN_CUES = Object.freeze({
  vote: '轮到你：投票',
  speak: '轮到你：发言',
  last_words: '轮到你：遗言',
  wolf_chat: '轮到你：狼人讨论',
  wolf_kill: '轮到你：刀人',
  seer_check: '轮到你：查验',
  witch_action: '轮到你：女巫行动',
  hunter_shoot: '轮到你：开枪',
});

/**
 * Build an anti-spoiler HUD payload for StackChan firmware (`self.screen.set_werewolf_hud`).
 * ANTI-SPOILER INVARIANT: Never reads or emits any seat's `role`.
 */
export function buildWerewolfHudPayload(
  game,
  { speakingSeatNumber = 0, speaker = '', subtitle = '', active = true } = {},
) {
  if (!active || !game || typeof game !== 'object') {
    return {
      active: false,
      theme: 'day',
      phase_title: '',
      speaker: '',
      alive_mask: 511,
      speaking_seat: 0,
      human_seat: 0,
      subtitle: '',
    };
  }

  const seats = Array.isArray(game.seats) ? game.seats : [];
  const totalCount = Number(game.seatCount) || seats.length || 9;
  const mySeatId = String(game.mySeatId || '');
  let aliveMask = 0;
  let aliveCount = 0;
  let humanSeat = 0;

  if (seats.length > 0) {
    for (const seat of seats) {
      const num = Number(seat?.seatNumber || 0);
      if (!Number.isInteger(num) || num < 1 || num > 9) continue;
      if (seat?.alive !== false && seat?.isAlive !== false) {
        aliveMask |= (1 << (num - 1));
        aliveCount += 1;
      }
      if (!humanSeat && (seat?.kind === 'human' || (mySeatId && String(seat?.seatId || '') === mySeatId))) {
        humanSeat = num;
      }
    }
  } else {
    const clampedTotal = Math.min(9, Math.max(1, totalCount));
    aliveMask = (1 << clampedTotal) - 1;
    aliveCount = totalCount;
  }

  const phase = String(game.phase || '').trim().toLowerCase();
  let theme = 'day';
  if (phase === 'finished') theme = 'review';
  else if (phase.startsWith('night')) theme = 'night';
  else if (phase.includes('vote')) theme = 'vote';

  const round = Math.max(1, Number(game.round || 1) || 1);
  let phaseTitle = '';
  if (phase === 'finished') {
    const winner = String(game.winner || '').trim().toLowerCase();
    const winnerLabel = (winner === 'wolf' || winner === 'wolves')
      ? '狼人胜'
      : ((winner === 'good' || winner === 'villager' || winner === 'villagers') ? '好人胜' : '游戏结束');
    phaseTitle = `终局复盘 · ${winnerLabel}`;
  } else if (theme === 'night') {
    const label = HUD_PHASE_LABELS[phase] || '夜间行动';
    phaseTitle = `第${round}夜 · ${label} · 存活${aliveCount}/${totalCount}`;
  } else {
    const label = HUD_PHASE_LABELS[phase] || (theme === 'vote' ? '放逐投票' : '白天发言');
    phaseTitle = `第${round}天 · ${label} · 存活${aliveCount}/${totalCount}`;
  }

  let resolvedSpeaker = String(speaker || '').trim();
  if (!resolvedSpeaker && game.isHumanTurn) {
    const action = String(game.allowedActions?.action || '').trim();
    resolvedSpeaker = HUD_HUMAN_CUES[action] || '轮到你行动';
  }

  const rawSeat = Number(speakingSeatNumber || 0);
  const speakingSeat = Number.isInteger(rawSeat) && rawSeat >= 1 && rawSeat <= 9 ? rawSeat : 0;

  return {
    active: true,
    theme,
    phase_title: clampHudText(phaseTitle, 48),
    speaker: clampHudText(resolvedSpeaker, 28),
    alive_mask: aliveMask,
    speaking_seat: speakingSeat,
    human_seat: humanSeat,
    subtitle: clampHudText(subtitle, 160),
  };
}

export function extractPublicNarrationItems(game) {
  if (!game || typeof game !== 'object') return [];
  // ANTI-SPOILER INVARIANT: Only project game.channels.public.
  const publicEntries = Array.isArray(game?.channels?.public) ? game.channels.public : [];
  const speechesMap = new Map(
    (Array.isArray(game.speeches) ? game.speeches : []).filter((s) => s?.id).map((s) => [s.id, s]),
  );
  const seatsMap = new Map(
    (Array.isArray(game.seats) ? game.seats : []).filter((s) => s?.seatId).map((s) => [s.seatId, s]),
  );
  const seatCount = Number(game.seatCount) || seatsMap.size || 9;
  const gameId = String(game.gameId || '');

  return publicEntries
    .filter((e) => e && e.id && e.text && (e.kind === 'moderator' || speechesMap.has(e.id)))
    .map((e) => {
      const isMod = e.kind === 'moderator';
      const speech = speechesMap.get(e.id);
      const seatId = isMod ? '' : String(e.seatId || speech?.seatId || '');
      const seat = seatId ? seatsMap.get(seatId) : null;
      const seatNumber = isMod ? 0 : Number(seat?.seatNumber || speech?.seatNumber || e.seatNumber || 0) || 0;
      const seatKind = isMod ? '' : (seat?.kind === 'human' || speech?.kind === 'human' ? 'human' : 'ai');
      const model = isMod ? '' : String(speech?.model || seat?.model || e.model || '').trim();
      const author = isMod
        ? '裁判'
        : String(seat?.name || seat?.label || speech?.seatLabel || e.author || (seatNumber ? `${seatNumber}号` : '玩家'));
      const voice = isMod ? MODERATOR_VOICE : String(speech?.voice || seat?.voice || e.voice || '');
      return {
        key: `ww:${gameId}:${e.id}`,
        id: e.id,
        gameId,
        kind: isMod ? 'moderator' : 'player',
        seatId,
        seatNumber,
        seatKind,
        model,
        author,
        voice,
        pan: computeSeatPanAngle(isMod ? 0 : seatNumber, seatCount),
        emotion: inferNarrationEmotion(isMod, e.text),
        text: String(e.text),
      };
    });
}

export function coalesceConsecutiveModeratorItems(items, { maxChars = 220 } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Math.max(1, Number(maxChars) || 220);
  const out = [];
  let modFirstNonNeutral = '';

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const itemKeys = Array.isArray(item.keys) && item.keys.length > 0 ? [...item.keys] : [item.key];
    if (item.kind !== 'moderator') {
      modFirstNonNeutral = '';
      out.push({ ...item, keys: itemKeys });
      continue;
    }
    const prev = out[out.length - 1];
    const joined = prev && prev.kind === 'moderator' ? `${prev.text} ${item.text}` : '';
    if (prev && prev.kind === 'moderator' && joined.length <= limit) {
      prev.text = joined;
      prev.keys.push(...itemKeys);
      const emo = item.emotion || 'neutral';
      if (!modFirstNonNeutral && emo !== 'neutral') modFirstNonNeutral = emo;
      prev.emotion = emo !== 'neutral' ? emo : (modFirstNonNeutral || 'neutral');
    } else {
      const emo = item.emotion || 'neutral';
      modFirstNonNeutral = emo !== 'neutral' ? emo : '';
      out.push({ ...item, emotion: emo, keys: itemKeys });
    }
  }
  return out;
}

function sleepAbortable(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  if (delay <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timerId);
      signal?.removeEventListener?.('abort', done);
      resolve();
    };
    const timerId = setTimeout(done, delay);
    if (typeof timerId.unref === 'function') timerId.unref();
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

function parseSeatNum(token) {
  if (!token) return NaN;
  if (/^\d+$/.test(token)) return Number(token);
  if (token === '十') return 10;
  if (token.startsWith('十') && token.length === 2 && CN_DIGITS[token[1]]) return 10 + CN_DIGITS[token[1]];
  return CN_DIGITS[token] || NaN;
}

function findValidTarget(transcript, validTargets) {
  for (const re of SEAT_PATTERNS) {
    const match = transcript.match(re);
    if (!match) continue;
    const num = parseSeatNum(match[1]);
    if (Number.isFinite(num) && num > 0) {
      return validTargets.find((t) => Number(t?.seatNumber) === num) || null;
    }
  }
  return null;
}

function formatInvalidTargetError(validTargets) {
  const nums = validTargets.map((t) => Number(t?.seatNumber)).filter((n) => Number.isFinite(n) && n > 0);
  return nums.length > 0 ? `请说明合法座位号，可选：${nums.join('号、')}号。` : '当前没有可选的合法座位。';
}

function hasActiveAllowedAction(game) {
  const allowed = game?.allowedActions;
  return Boolean(game?.isHumanTurn && allowed && allowed.active !== false && allowed.action);
}

export function parseWerewolfVoiceAction(transcript, game) {
  const allowed = game?.allowedActions;
  if (!hasActiveAllowedAction(game)) {
    return { ok: false, code: 'NOT_HUMAN_TURN', error: '当前还没有轮到你行动。' };
  }
  const clean = String(transcript || '').trim();
  const action = String(allowed.action || '');
  const validTargets = Array.isArray(allowed.validTargets) ? allowed.validTargets : [];

  if (action === 'speak' || action === 'last_words' || action === 'wolf_chat') {
    if ((!clean || /^(?:跳过|过|不发言|skip)$/i.test(clean)) && allowed.canSkip) {
      return { ok: true, payload: { action, text: '' }, summary: '已跳过。' };
    }
    if (!clean) return { ok: false, code: 'EMPTY_SPEECH', error: '请说出你的发言内容。' };
    return { ok: true, payload: { action, text: clean }, summary: '已提交发言。' };
  }

  if (action === 'vote' || action === 'wolf_kill' || action === 'seer_check') {
    const target = findValidTarget(clean, validTargets);
    if (!target) return { ok: false, code: 'INVALID_TARGET', error: formatInvalidTargetError(validTargets) };
    return { ok: true, payload: { action, targetSeatId: target.seatId }, summary: `已选择 ${target.seatNumber} 号。` };
  }

  if (action === 'witch_action') {
    const wantsPoison = /(?:毒|poison)/i.test(clean) && !/(?:不毒|不用毒|别毒)/i.test(clean);
    const wantsSave = /(?:救|解药|save)/i.test(clean) && !/(?:不救|不用解药|别救)/i.test(clean);
    if (wantsPoison && wantsSave) {
      return { ok: false, code: 'WITCH_DOUBLE_USE', error: '同晚不能同时使用解药和毒药，请只选择一项。' };
    }
    if (wantsPoison) {
      if (!allowed.canPoison) return { ok: false, code: 'CANNOT_POISON', error: '今晚无法使用毒药。' };
      const target = findValidTarget(clean, validTargets);
      if (!target) return { ok: false, code: 'INVALID_TARGET', error: formatInvalidTargetError(validTargets) };
      return {
        ok: true,
        payload: { action: 'witch_action', poisonTargetSeatId: target.seatId },
        summary: `已对 ${target.seatNumber} 号使用毒药。`,
      };
    }
    if (wantsSave) {
      if (!allowed.canSave) return { ok: false, code: 'CANNOT_SAVE', error: '今晚无法使用解药。' };
      return { ok: true, payload: { action: 'witch_action', save: true }, summary: '已使用解药。' };
    }
    if (/(?:不用|不救|不毒|别救|别毒|跳过|^过$|放弃|skip)/i.test(clean)) {
      return { ok: true, payload: { action: 'witch_action' }, summary: '本晚不使用药水。' };
    }
    return { ok: false, code: 'UNCLEAR_WITCH_ACTION', error: '请说明是否使用解药、毒药（加座位号）或跳过。' };
  }

  if (action === 'hunter_shoot') {
    if (/(?:不开枪|不带|放弃|跳过|^过$|skip)/i.test(clean)) {
      return { ok: true, payload: { action: 'hunter_shoot', targetSeatId: null }, summary: '已放弃开枪。' };
    }
    const target = findValidTarget(clean, validTargets);
    if (!target) return { ok: false, code: 'INVALID_TARGET', error: formatInvalidTargetError(validTargets) };
    return { ok: true, payload: { action: 'hunter_shoot', targetSeatId: target.seatId }, summary: `已开枪带走 ${target.seatNumber} 号。` };
  }

  return { ok: false, code: 'UNSUPPORTED_ACTION', error: `暂不支持当前行动：${action || '未知'}。` };
}

export function buildHumanTurnPrompt(game) {
  const allowed = game?.allowedActions;
  if (!hasActiveAllowedAction(game)) return '';
  const targets = (Array.isArray(allowed.validTargets) ? allowed.validTargets : []).map((t) => `${t.seatNumber}号`).join('、');
  switch (allowed.action) {
    case 'speak': return '轮到你发言了，请说话。';
    case 'last_words': return '轮到你发表遗言了，请说话。';
    case 'wolf_chat': return '轮到你在狼人频道发言了，请说话。';
    case 'vote': return targets ? `轮到你投票了，可选：${targets}。` : '轮到你投票了，请说出座位号。';
    case 'wolf_kill': return targets ? `狼人请刀人，可选：${targets}。` : '狼人请说明目标座位号。';
    case 'seer_check': return targets ? `预言家请查验，可选：${targets}。` : '预言家请说明查验座位号。';
    case 'witch_action': {
      const opts = [
        ...(allowed.canSave ? ['救人'] : []),
        ...(allowed.canPoison ? [targets ? `毒人（可选：${targets}）` : '毒人'] : []),
        '跳过',
      ];
      return `女巫请行动，可以${opts.join('、')}。`;
    }
    case 'hunter_shoot':
      return targets ? `猎人请决定是否开枪，可选：${targets}，或说不开枪。` : '猎人请决定是否开枪。';
    default: return '轮到你行动了，请说明操作。';
  }
}

export function createWerewolfController({
  werewolfClient,
  speakItem,
  emoteMove = null,
  onStateChange = null,
  getFocusSignal = null,
  pollIntervalMs = 2000,
  interItemGapMs = 350,
  logger = console,
} = {}) {
  let boundGameId = '';
  let latestGame = null;
  let autoStepEnabled = true;
  let preferHubTtsEnabled = true;
  let hubTtsDisabled = false;
  let spokenKeys = new Set();
  let promptedTurnKey = '';
  let timer = null;
  let scheduledTickTimer = null;
  let ticking = false;
  let bindAbort = null;
  let narrationAbort = null;
  let bindEpoch = 0;
  let focusPaused = false;
  let userPaused = false;
  let pendingTick = false;
  let opChain = Promise.resolve();
  const gapMs = Math.max(0, Number(interItemGapMs) || 0);

  function runSerialized(fn) {
    const run = opChain.then(() => fn());
    opChain = run.catch(() => {});
    return run;
  }

  async function waitInterItemGap(epoch, signal) {
    if (gapMs > 0 && epoch === bindEpoch && !signal?.aborted) {
      await sleepAbortable(gapMs, signal);
    }
  }

  const isActive = () => Boolean(boundGameId);
  const getState = () => ({
    active: Boolean(boundGameId),
    gameId: boundGameId,
    phase: String(latestGame?.phase || ''),
    round: Number(latestGame?.round || 0),
    revision: Number(latestGame?.revision || 0),
    paused: Boolean(latestGame?.paused),
    focusPaused,
    userPaused,
    isHumanTurn: Boolean(latestGame?.isHumanTurn),
    mySeatId: String(latestGame?.mySeatId || ''),
    autoStep: autoStepEnabled,
    spokenCount: spokenKeys.size,
  });

  const notifyState = (state) => {
    if (typeof onStateChange === 'function') {
      try { onStateChange(state); } catch { /* ignore */ }
    }
  };

  function clearScheduledTick() {
    pendingTick = false;
    if (scheduledTickTimer) { clearTimeout(scheduledTickTimer); scheduledTickTimer = null; }
  }

  function scheduleTick() {
    if (!boundGameId || userPaused || scheduledTickTimer) return;
    if (ticking) { pendingTick = true; return; }
    scheduledTickTimer = setTimeout(() => {
      scheduledTickTimer = null;
      if (boundGameId && !userPaused) void tick();
    }, 0);
    if (typeof scheduledTickTimer.unref === 'function') scheduledTickTimer.unref();
  }

  function interruptNarration() {
    if (!boundGameId) return false;
    clearScheduledTick();
    if (narrationAbort) { narrationAbort.abort(); narrationAbort = null; }
    return true;
  }

  function setFocusPaused(paused, { userPaused: nextUserPaused = false } = {}) {
    focusPaused = Boolean(paused);
    userPaused = focusPaused ? Boolean(nextUserPaused) : false;
    if (focusPaused) {
      if (userPaused) clearScheduledTick();
      else if (scheduledTickTimer) { clearTimeout(scheduledTickTimer); scheduledTickTimer = null; }
      if (narrationAbort) { narrationAbort.abort(); narrationAbort = null; }
    } else if (boundGameId) {
      scheduleTick();
    }
  }

  function skipCurrent() {
    if (!boundGameId) return false;
    if (narrationAbort) { narrationAbort.abort(); narrationAbort = null; }
    if (!focusPaused && !userPaused) scheduleTick();
    return true;
  }

  async function emitCue(text, emotion = 'neutral', pan = 0, postState = '', signal = null) {
    if (!text || signal?.aborted) return;
    if (typeof emoteMove === 'function') await Promise.resolve(emoteMove({ emotion, pan, item: null })).catch(() => {});
    if (signal?.aborted) return;
    if (typeof speakItem === 'function') {
      await speakItem({
        text,
        voice: MODERATOR_VOICE,
        emotion,
        pan,
        audio: null,
        contentType: '',
        item: null,
        ...(postState ? { postState } : {}),
        ...(signal ? { signal } : {}),
      });
    }
  }

  async function fetchItemTts(item, epoch, signal) {
    if (!preferHubTtsEnabled || hubTtsDisabled || typeof werewolfClient?.synthesizeGameTts !== 'function') {
      return { audio: null, contentType: '' };
    }
    try {
      const tts = await werewolfClient.synthesizeGameTts(boundGameId, { text: item.text, seatId: item.seatId, voice: item.voice, signal });
      if (epoch !== bindEpoch || signal?.aborted) return null;
      if (tts?.audio) return { audio: tts.audio, contentType: tts.contentType || 'audio/mpeg' };
      hubTtsDisabled = true;
    } catch (err) {
      if (epoch !== bindEpoch || signal?.aborted) return null;
      logger?.warn?.('[werewolfBridge] Hub TTS failed; falling back to local TTS:', err?.message || err);
      hubTtsDisabled = true;
    }
    return { audio: null, contentType: '' };
  }

  async function drainPublicItems(game, { epoch, signal } = {}) {
    if (!game || epoch !== bindEpoch || signal?.aborted) return false;
    const postState = game.phase === 'finished'
      ? 'idle'
      : (hasActiveAllowedAction(game) ? 'listening' : 'thinking');
    const pending = extractPublicNarrationItems(game).filter((item) => !spokenKeys.has(item.key));
    const queue = coalesceConsecutiveModeratorItems(pending);
    let spokeAny = false;
    for (let i = 0; i < queue.length; i += 1) {
      const item = queue[i];
      if (epoch !== bindEpoch || signal?.aborted) break;
      for (const k of (Array.isArray(item.keys) ? item.keys : [item.key])) {
        spokenKeys.add(k);
      }
      const tts = await fetchItemTts(item, epoch, signal);
      if (!tts) break;
      if (typeof emoteMove === 'function') await Promise.resolve(emoteMove({ emotion: item.emotion, pan: item.pan, item })).catch(() => {});
      if (epoch !== bindEpoch || signal?.aborted) break;
      if (typeof speakItem === 'function') {
        await speakItem({ text: item.text, voice: item.voice, emotion: item.emotion, pan: item.pan, audio: tts.audio, contentType: tts.contentType, item, postState, signal });
        spokeAny = true;
        if (i < queue.length - 1) await waitInterItemGap(epoch, signal);
      }
    }
    return spokeAny;
  }

  async function maybeAnnounceHumanTurn(game, epoch, signal) {
    if (epoch !== bindEpoch || signal?.aborted || !hasActiveAllowedAction(game)) return;
    const turnKey = `${game.revision ?? ''}:${game.phase ?? ''}:${game.allowedActions.action ?? ''}`;
    if (promptedTurnKey === turnKey) return;
    promptedTurnKey = turnKey;
    await emitCue(buildHumanTurnPrompt(game), 'curious', 0, 'listening', signal);
  }

  async function maybeNarrateGameReview(game, { epoch, signal } = {}) {
    if (!game || game.phase !== 'finished' || epoch !== bindEpoch || signal?.aborted) return;
    if (typeof werewolfClient?.requestGameReview !== 'function') return;
    const reviewKey = `ww:${boundGameId}:__review__`;
    if (spokenKeys.has(reviewKey)) return;
    spokenKeys.add(reviewKey);
    let review = null;
    try {
      review = await werewolfClient.requestGameReview(boundGameId, { signal });
    } catch (err) {
      if (epoch === bindEpoch && !signal?.aborted) {
        logger?.warn?.('[werewolfBridge] Game review fetch failed; ignoring:', err?.message || err);
      }
      return;
    }
    if (epoch !== bindEpoch || signal?.aborted) return;
    const reviewText = String(review?.spokenSummary || review?.headline || '').trim();
    if (!reviewText) return;
    const reviewItem = {
      key: reviewKey,
      id: '__review__',
      gameId: boundGameId,
      kind: 'moderator',
      seatId: '',
      seatNumber: 0,
      author: '复盘',
      voice: MODERATOR_VOICE,
      pan: 0,
      emotion: 'happy',
      text: reviewText,
    };
    const tts = await fetchItemTts(reviewItem, epoch, signal);
    if (!tts || epoch !== bindEpoch || signal?.aborted) return;
    if (typeof emoteMove === 'function') {
      await Promise.resolve(emoteMove({ emotion: 'happy', pan: 0, item: reviewItem })).catch(() => {});
    }
    if (epoch !== bindEpoch || signal?.aborted) return;
    if (typeof speakItem === 'function') {
      await speakItem({
        text: reviewText,
        voice: MODERATOR_VOICE,
        emotion: 'happy',
        pan: 0,
        audio: tts.audio,
        contentType: tts.contentType,
        item: reviewItem,
        postState: 'idle',
        subtitlePrefix: '[复盘] ',
        signal,
      });
    }
  }

  function buildNarrationSignal(controller) {
    const focusSignal = typeof getFocusSignal === 'function' ? getFocusSignal() : null;
    const signals = [controller.signal];
    if (bindAbort?.signal) signals.push(bindAbort.signal);
    if (focusSignal) {
      if (focusSignal.aborted) { controller.abort(focusSignal.reason); return controller.signal; }
      signals.push(focusSignal);
    }
    return signals.length > 1 && typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : controller.signal;
  }

  async function applyGameUpdate(game, epoch) {
    if (!game || epoch !== bindEpoch || bindAbort?.signal?.aborted) return { aborted: true };
    latestGame = game;
    if (focusPaused) return { aborted: false, deferred: true };
    const controller = new AbortController();
    narrationAbort = controller;
    const signal = buildNarrationSignal(controller);
    try {
      const spokeAny = await drainPublicItems(game, { epoch, signal });
      if (epoch !== bindEpoch || signal.aborted || focusPaused) return { aborted: signal.aborted };
      if (game.phase === 'finished') {
        const reviewKey = `ww:${boundGameId}:__review__`;
        if (spokeAny && typeof werewolfClient?.requestGameReview === 'function' && !spokenKeys.has(reviewKey)) {
          await waitInterItemGap(epoch, signal);
        }
        await maybeNarrateGameReview(game, { epoch, signal });
        if (epoch !== bindEpoch || signal.aborted || focusPaused) return { aborted: signal.aborted };
        notifyState('idle');
        return { aborted: false };
      }
      if (spokeAny && hasActiveAllowedAction(game)) {
        const turnKey = `${game.revision ?? ''}:${game.phase ?? ''}:${game.allowedActions.action ?? ''}`;
        if (promptedTurnKey !== turnKey) await waitInterItemGap(epoch, signal);
      }
      await maybeAnnounceHumanTurn(game, epoch, signal);
      if (epoch !== bindEpoch || signal.aborted || focusPaused) return { aborted: signal.aborted };
      if (hasActiveAllowedAction(game)) notifyState('listening');
      return { aborted: false };
    } finally {
      if (narrationAbort === controller) narrationAbort = null;
    }
  }

  function unbindGame() {
    const previousGameId = boundGameId;
    bindEpoch += 1;
    if (timer) { clearInterval(timer); timer = null; }
    clearScheduledTick();
    if (narrationAbort) { narrationAbort.abort(); narrationAbort = null; }
    if (bindAbort) { bindAbort.abort(); bindAbort = null; }
    boundGameId = ''; latestGame = null; spokenKeys = new Set(); promptedTurnKey = ''; hubTtsDisabled = false; ticking = false;
    focusPaused = false; userPaused = false;
    if (previousGameId) notifyState('idle');
    return { ok: true, previousGameId };
  }

  async function tick() {
    if (!boundGameId || ticking || userPaused) return;
    ticking = true;
    const epoch = bindEpoch;
    return runSerialized(async () => {
      if (!boundGameId || userPaused || epoch !== bindEpoch) {
        if (epoch === bindEpoch) ticking = false;
        return;
      }
      const gameSignal = bindAbort?.signal || null;
      try {
        const game = await werewolfClient.getGame(boundGameId, { signal: gameSignal });
        if (epoch !== bindEpoch || gameSignal?.aborted) return;
        const firstUpdate = await applyGameUpdate(game, epoch);
        if (epoch !== bindEpoch || gameSignal?.aborted || userPaused || (!focusPaused && firstUpdate?.aborted)) return;
        if (autoStepEnabled && !game?.paused && !game?.isHumanTurn && game?.phase !== 'finished') {
          if (!focusPaused) notifyState('thinking');
          const stepRes = await werewolfClient.stepGame(boundGameId, { signal: gameSignal });
          if (epoch !== bindEpoch || gameSignal?.aborted) return;
          await applyGameUpdate(stepRes?.game, epoch);
        }
      } catch (err) {
        if (epoch === bindEpoch && !gameSignal?.aborted) logger?.warn?.('[werewolfBridge] tick failed:', err?.message || err);
      } finally {
        if (epoch === bindEpoch) {
          ticking = false;
          if (pendingTick && boundGameId && !userPaused) {
            pendingTick = false;
            scheduleTick();
          }
        }
      }
    });
  }

  async function bindGame(gameId, { autoStep = true, seedExisting = true, preferHubTts = true } = {}) {
    const trimmed = typeof gameId === 'string' ? gameId.trim() : '';
    if (!isValidGameId(trimmed)) return { ok: false, error: `Invalid gameId: ${String(gameId ?? '')}` };
    if (boundGameId && boundGameId === trimmed) {
      autoStepEnabled = Boolean(autoStep);
      preferHubTtsEnabled = Boolean(preferHubTts);
      return { ok: true, alreadyBound: true, state: getState() };
    }
    unbindGame();
    const epoch = bindEpoch;
    const controller = new AbortController();
    bindAbort = controller;
    let game;
    try {
      game = await werewolfClient.getGame(trimmed, { signal: controller.signal });
    } catch (err) {
      if (bindAbort === controller) bindAbort = null;
      return { ok: false, error: err?.message || String(err) };
    }
    if (epoch !== bindEpoch || controller.signal.aborted) {
      return { ok: false, error: 'Werewolf bind was superseded or unbound.' };
    }
    boundGameId = trimmed; latestGame = game; autoStepEnabled = Boolean(autoStep);
    preferHubTtsEnabled = Boolean(preferHubTts); hubTtsDisabled = false; promptedTurnKey = '';
    spokenKeys = new Set(seedExisting ? extractPublicNarrationItems(game).map((i) => i.key) : []);
    timer = setInterval(() => { void tick(); }, Math.max(50, Number(pollIntervalMs) || 2000));
    if (typeof timer.unref === 'function') timer.unref();
    if (!seedExisting || game?.isHumanTurn) void tick();
    return { ok: true, state: getState() };
  }

  async function stepNow() {
    if (!boundGameId) return { ok: false, error: 'No werewolf game is bound.' };
    const epoch = bindEpoch;
    return runSerialized(async () => {
      if (!boundGameId || epoch !== bindEpoch) return { ok: false, error: 'Werewolf game was unbound during step.' };
      const res = await werewolfClient.stepGame(boundGameId, { signal: bindAbort?.signal || null });
      if (epoch !== bindEpoch) return { ok: false, error: 'Werewolf game was unbound during step.' };
      await applyGameUpdate(res?.game, epoch);
      return { ok: true, stepped: Boolean(res?.stepped), waitingForHuman: Boolean(res?.waitingForHuman), state: getState() };
    });
  }

  async function handleVoiceInput(transcript) {
    if (!boundGameId) return { ok: false, handled: false, error: 'No werewolf game is bound.' };
    const clean = String(transcript || '').trim();
    if (/^(?:退出|结束|停止|关闭)\s*(?:狼人杀|游戏|播报)/i.test(clean)) {
      unbindGame();
      await emitCue('已退出狼人杀模式。', 'neutral', 0);
      return { ok: true, handled: true, unbound: true };
    }
    const epoch = bindEpoch;
    return runSerialized(async () => {
      if (!boundGameId || epoch !== bindEpoch) return { ok: false, handled: true, error: 'Werewolf game was unbound.' };
      const gameSignal = bindAbort?.signal || null;
      const cueCtrl = new AbortController();
      narrationAbort = cueCtrl;
      const cueSignal = buildNarrationSignal(cueCtrl);
      try {
        let game = latestGame;
        if (typeof werewolfClient?.getGame === 'function') {
          try {
            game = await werewolfClient.getGame(boundGameId, { signal: gameSignal });
            if (epoch !== bindEpoch) return { ok: false, handled: true, error: 'Werewolf game was unbound.' };
            latestGame = game;
          } catch { /* fall back to cached snapshot */ }
        }
        const parsed = parseWerewolfVoiceAction(clean, game);
        if (!parsed.ok) {
          await emitCue(parsed.error, 'neutral', 0, '', cueSignal);
          return { ok: false, handled: true, error: parsed.error };
        }
        const actionPayload = Number.isInteger(game?.revision) ? { ...parsed.payload, revision: game.revision } : parsed.payload;
        let res;
        try {
          res = await werewolfClient.submitHumanAction(boundGameId, actionPayload);
        } catch (err) {
          if (epoch !== bindEpoch) return { ok: false, handled: true, error: 'Werewolf game was unbound.' };
          const msg = err?.message || String(err);
          await emitCue('提交行动失败，请重试。', 'sad', 0, '', cueSignal);
          return { ok: false, handled: true, error: msg };
        }
        if (epoch !== bindEpoch) return { ok: false, handled: true, error: 'Werewolf game was unbound.' };
        if (res?.game) latestGame = res.game;
        await emitCue(parsed.summary, 'happy', 0, '', cueSignal);
        if (!cueSignal.aborted && !focusPaused && extractPublicNarrationItems(latestGame).some((i) => !spokenKeys.has(i.key))) {
          await waitInterItemGap(epoch, cueSignal);
        }
        if (!cueSignal.aborted) {
          if (narrationAbort === cueCtrl) narrationAbort = null;
          await applyGameUpdate(latestGame, epoch);
        }
        return { ok: true, handled: true, action: parsed.payload.action, state: getState() };
      } finally {
        if (narrationAbort === cueCtrl) narrationAbort = null;
      }
    });
  }

  return { bindGame, unbindGame, stepNow, handleVoiceInput, tick, setFocusPaused, skipCurrent, interruptNarration, getState, isActive };
}
