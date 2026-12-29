export const MODERATOR_VOICE = 'multi_female_wenroushunv_v3_uranus_bigtts';
export const AZURE_MODERATOR_VOICE = 'zh-CN-XiaochenNeural';

const WEREWOLF_VOICE_PAIRS = Object.freeze([
  Object.freeze({ volcengine: MODERATOR_VOICE, azure: AZURE_MODERATOR_VOICE }),
  Object.freeze({ volcengine: 'multi_male_taocheng_v3_uranus_bigtts', azure: 'zh-CN-YunyangNeural' }),
  Object.freeze({ volcengine: 'multi_female_chunribu_v3_uranus_bigtts', azure: 'zh-CN-XiaoyiNeural' }),
  Object.freeze({ volcengine: 'multi_male_yangguangqingnian_v3_uranus_bigtts', azure: 'zh-CN-YunxiNeural' }),
  Object.freeze({ volcengine: 'multi_female_tuanzi_v3_uranus_bigtts', azure: 'zh-CN-XiaoxiaoNeural' }),
  Object.freeze({ volcengine: 'multi_male_kailangdidi_v3_uranus_bigtts', azure: 'zh-CN-YunjianNeural' }),
  Object.freeze({ volcengine: 'multi_female_wenrouxiaoya_v3_uranus_bigtts', azure: 'zh-CN-YunzeNeural' }),
]);

export function mapWerewolfVoiceToProvider(voice, provider = 'volcengine') {
  const clean = String(voice || '').trim();
  const target = String(provider || 'volcengine').trim().toLowerCase() === 'azure' ? 'azure' : 'volcengine';
  const matched = clean ? WEREWOLF_VOICE_PAIRS.find((p) => p.volcengine === clean || p.azure === clean) : null;
  if (matched) return matched[target];
  return target === 'azure' ? AZURE_MODERATOR_VOICE : MODERATOR_VOICE;
}

export function resolveWerewolfTtsProvider({ speechProvider = null, getTtsProvider = null } = {}) {
  if (!speechProvider?.configured) return '';
  const explicit = typeof speechProvider.getTtsProvider === 'function'
    ? speechProvider.getTtsProvider()
    : (typeof getTtsProvider === 'function' ? getTtsProvider() : '');
  const caps = typeof speechProvider.getCachedCapabilities === 'function'
    ? speechProvider.getCachedCapabilities({ allowStale: true })
    : null;
  const volcUsable = Boolean(caps?.providers?.volcengine?.configured && caps?.providers?.volcengine?.capabilities?.tts !== false);
  const azureUsable = Boolean(caps?.providers?.azure?.configured && caps?.providers?.azure?.capabilities?.tts !== false);
  if (explicit === 'azure') return 'azure';
  if (explicit === 'volcengine') return volcUsable || !azureUsable ? 'volcengine' : 'azure';
  if (caps?.providers) return volcUsable ? 'volcengine' : (azureUsable ? 'azure' : '');
  return speechProvider.provider === 'azure' ? 'azure' : '';
}

export function canUseDirectWerewolfSpeech({ speechProvider = null, getTtsProvider = null } = {}) {
  if (!speechProvider?.configured || typeof speechProvider.synthesizeStream !== 'function') return false;
  if (resolveWerewolfTtsProvider({ speechProvider, getTtsProvider }) !== 'volcengine') return false;
  if (typeof speechProvider.canOpenBidirectionalTtsStream === 'function'
    && !speechProvider.canOpenBidirectionalTtsStream({ voice: MODERATOR_VOICE })) {
    return false;
  }
  const caps = typeof speechProvider.getCachedCapabilities === 'function'
    ? speechProvider.getCachedCapabilities({ allowStale: true })
    : null;
  if (caps?.providers) {
    return Boolean(caps.providers.volcengine?.configured && caps.providers.volcengine?.capabilities?.tts !== false);
  }
  return false;
}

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
