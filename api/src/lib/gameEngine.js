'use strict';
const { compareHostCapacity, normalizeHostCapacity, isHostExecutionHealthy } = require('./hostCapacity');

const crypto = require('node:crypto');
const { sanitizeId } = require('./protocol');

const GAME_TYPES = Object.freeze({
  UNDERCOVER: 'undercover',
});

const GAME_PHASES = Object.freeze({
  SPEAKING: 'speaking',
  VOTING: 'voting',
  PK_SPEAKING: 'pk_speaking',
  PK_VOTING: 'pk_voting',
  REVEAL_VOTE: 'reveal_vote',
  FINISHED: 'finished',
});

const GAME_PERSONAS = Object.freeze([
  { id: 'logic', name: '逻辑派', hint: '善于抓住他人描述的细节矛盾，推理清晰克制', voice: 'zh-CN-YunyangNeural' },
  { id: 'direct', name: '直球派', hint: '说话爽快直接，想到什么说什么，偶尔容易说漏嘴', voice: 'zh-CN-YunxiNeural' },
  { id: 'actor', name: '爱演戏', hint: '喜欢故布疑阵、制造悬念，擅长伪装和反问', voice: 'zh-CN-XiaoxiaoNeural' },
  { id: 'cautious', name: '谨慎派', hint: '描述偏保守宽泛，先听别人说再小心表态', voice: 'zh-CN-YunzeNeural' },
  { id: 'counter', name: '反咬派', hint: '被怀疑时会果断反击，善于把焦点引向别人', voice: 'zh-CN-XiaoyiNeural' },
]);

const MODERATOR_VOICE = 'zh-CN-XiaochenNeural';
const SEAT_VOICE_POOL = Object.freeze([
  'zh-CN-YunyangNeural',
  'zh-CN-XiaoyiNeural',
  'zh-CN-YunxiNeural',
  'zh-CN-XiaoxiaoNeural',
  'zh-CN-YunjianNeural',
  'zh-CN-YunzeNeural',
]);

const ALLOWED_AZURE_VOICES = Object.freeze([
  MODERATOR_VOICE,
  ...SEAT_VOICE_POOL,
]);

function pickSeatVoice(personaName, seatIndex, usedVoices = new Set()) {
  const matched = GAME_PERSONAS.find((p) => p.name === personaName || p.id === personaName);
  if (matched && matched.voice && !usedVoices.has(matched.voice)) {
    usedVoices.add(matched.voice);
    return matched.voice;
  }
  const unused = SEAT_VOICE_POOL.find((v) => !usedVoices.has(v));
  if (unused) {
    usedVoices.add(unused);
    return unused;
  }
  return SEAT_VOICE_POOL[Math.max(0, Number(seatIndex) || 0) % SEAT_VOICE_POOL.length];
}

const WORD_PAIRS = Object.freeze([
  { category: '水果', civilianWord: '苹果', undercoverWord: '梨', clues: { civilian: ['脆脆的常见水果', '红红绿绿圆圆的', '削皮吃很香甜'], undercover: ['汁水特别多的水果', '秋天吃很润喉', '形状有点像小葫芦'] } },
  { category: '饮品', civilianWord: '牛奶', undercoverWord: '豆浆', clues: { civilian: ['早餐常喝的白色饮品', '冰的热的都很好喝', '配面包饼干很搭'], undercover: ['热乎乎的植物饮品', '早餐摊经常配油条', '现磨的味道很香'] } },
  { category: '宠物', civilianWord: '小猫', undercoverWord: '小狗', clues: { civilian: ['毛茸茸的家里伙伴', '走路静悄悄很灵活', '爱晒太阳爱打呼噜'], undercover: ['很热情的毛茸茸伙伴', '喜欢出门散步追球', '见到主人会摇尾巴'] } },
  { category: '出行', civilianWord: '自行车', undercoverWord: '滑板车', clues: { civilian: ['两个轮子靠自己动', '骑起来要保持平衡', '周末去公园很适合'], undercover: ['站上去一蹬就能滑', '公园广场小朋友爱玩', '折叠起来很轻便'] } },
  { category: '水果', civilianWord: '西瓜', undercoverWord: '哈密瓜', clues: { civilian: ['夏天解暑的大瓜', '切开汁水特别多', '冰镇之后超级甜'], undercover: ['瓜皮有网纹很香甜', '切开是橙黄色的果肉', '夏天吃起来脆甜脆甜的'] } },
  { category: '文具', civilianWord: '铅笔', undercoverWord: '钢笔', clues: { civilian: ['写字画画常用的笔', '写错了可以轻松擦掉', '用久了要削一削'], undercover: ['很有仪式感的写字笔', '需要灌墨水才能写', '笔尖滑滑的字很好看'] } },
  { category: '交通', civilianWord: '公交车', undercoverWord: '地铁', clues: { civilian: ['很多人一起坐的公共交通', '每一站都会报站名', '路上可以看到街景'], undercover: ['跑在轨道上的公共交通', '基本不会堵车很准点', '进站前要刷卡过闸机'] } },
  { category: '美食', civilianWord: '饺子', undercoverWord: '包子', clues: { civilian: ['皮包着馅儿的中式美食', '过年过节经常吃', '煮着吃蘸醋很香'], undercover: ['软软的面皮包着馅儿', '早餐冒着热气最好吃', '蒸笼里拿出来白白胖胖'] } },
  { category: '自然', civilianWord: '太阳', undercoverWord: '月亮', clues: { civilian: ['天空中每天都能见到', '亮堂堂的带来温暖', '早上从东边升起来'], undercover: ['夜空里最显眼的亮点', '有时候圆有时候弯', '晚上抬头常常能看见'] } },
  { category: '日用', civilianWord: '书包', undercoverWord: '行李箱', clues: { civilian: ['出门装东西的好帮手', '每天背在肩上很方便', '有很多小夹层放文具'], undercover: ['出远门装衣服的大箱子', '底下有轮子拉着走', '坐火车飞机常带它'] } },
  { category: '水果', civilianWord: '草莓', undercoverWord: '樱桃', clues: { civilian: ['红彤彤酸甜的小水果', '表面有好多小芝麻点', '做蛋糕顶饰特别好看'], undercover: ['小小一颗红亮亮的', '吃的时候要吐小核', '一串串摘下来很可爱'] } },
  { category: '日用', civilianWord: '牙刷', undercoverWord: '梳子', clues: { civilian: ['每天早上洗漱都要用', '放在卫生间的小工具', '有一排细细软软的毛'], undercover: ['每天整理仪表要用它', '有一排整齐的小齿', '出门前顺一顺很精神'] } },
  { category: '运动', civilianWord: '篮球', undercoverWord: '足球', clues: { civilian: ['操场上大家一起玩的球', '主要用手拍着往前跑', '投进高高的框里得分'], undercover: ['草地上奔跑踢来踢去', '主要靠脚传球和射门', '守门员要努力扑住它'] } },
  { category: '昆虫', civilianWord: '蝴蝶', undercoverWord: '蜜蜂', clues: { civilian: ['花园里飞来飞去的小家伙', '翅膀花花绿绿很漂亮', '喜欢停在花朵上休息'], undercover: ['花园里勤劳的小家伙', '飞起来会嗡嗡响', '会采花粉酿甜甜的蜜'] } },
  { category: '天气', civilianWord: '雨伞', undercoverWord: '雨衣', clues: { civilian: ['下雨天出门必备', '撑开就像一朵小蘑菇', '天晴还能拿来遮太阳'], undercover: ['下雨天穿在身上挡雨', '不用手举着很解放双手', '骑车或者走路都方便'] } },
  { category: '甜点', civilianWord: '蛋糕', undercoverWord: '面包', clues: { civilian: ['软软甜甜的烘焙美食', '过生日经常切着分', '上面常涂着奶油和水果'], undercover: ['烤得香喷喷的主食', '早餐配牛奶很常见', '表皮金黄里面松软'] } },
  { category: '动物', civilianWord: '熊猫', undercoverWord: '北极熊', clues: { civilian: ['胖乎乎很受欢迎的熊', '黑白配色特别显眼', '最爱抱着竹子慢慢啃'], undercover: ['生活在冰天雪地的大熊', '一身雪白的厚毛', '很会游泳也不怕冷'] } },
  { category: '配饰', civilianWord: '眼镜', undercoverWord: '墨镜', clues: { civilian: ['架在鼻梁上的小物件', '戴上能把世界看得更清', '看书上课很多人会戴'], undercover: ['架在鼻梁上酷酷的', '大太阳出门挡强光', '去海边度假很常戴'] } },
  { category: '数码', civilianWord: '电视', undercoverWord: '平板', clues: { civilian: ['一家人看动画片的屏幕', '通常挂在客厅墙上', '拿着遥控器换频道'], undercover: ['拿在手里就能点屏幕', '画画看视频都很轻便', '出门坐车也能带着'] } },
  { category: '动物', civilianWord: '企鹅', undercoverWord: '鸭子', clues: { civilian: ['摇摇摆摆走路很可爱', '不会飞但超级会游泳', '穿着黑背白肚的小礼服'], undercover: ['扁扁嘴巴水里游得欢', '叫起来嘎嘎嘎很热闹', '公园池塘里经常能看到'] } },
  { category: '交通', civilianWord: '火车', undercoverWord: '飞机', clues: { civilian: ['出远门坐的大型交通工具', '一节一节连得很长', '窗外风景一路往后跑'], undercover: ['飞在云层上面的交通工具', '有大大翅膀速度超快', '去很远的城市最省时间'] } },
  { category: '零食', civilianWord: '巧克力', undercoverWord: '糖果', clues: { civilian: ['甜甜的小零食很受欢迎', '棕色方块含在嘴里会化', '有一点点可可香气'], undercover: ['五颜六色包装的小零食', '甜甜的口味特别多', '过节口袋里常揣几颗'] } },
  { category: '家具', civilianWord: '沙发', undercoverWord: '床', clues: { civilian: ['家里软乎乎能躺能靠', '放在客厅大家一起坐', '看电影窝在上面最舒服'], undercover: ['家里每天晚上都要躺', '铺着被子和枕头', '困了上去睡个好觉'] } },
  { category: '冷饮', civilianWord: '冰淇淋', undercoverWord: '酸奶', clues: { civilian: ['冰冰凉凉甜甜的美味', '夏天吃一口超级降温', '放久了很快就会化掉'], undercover: ['冰冰凉凉浓稠的美味', '酸酸甜甜还能加水果', '早餐或饭后喝很舒服'] } },
]);

const DEFAULT_MAX_ROUNDS = 6;
const MIN_SEAT_COUNT = 3;
const MAX_SEAT_COUNT = 8;
const MAX_SPEECH_CHARS = 180;
const MAX_THOUGHT_CHARS = 260;

function getDefaultUndercoverCount(seatCount) {
  const count = Math.max(MIN_SEAT_COUNT, Math.min(MAX_SEAT_COUNT, Number(seatCount) || 4));
  return count >= 6 ? 2 : 1;
}

function normalizeUndercoverCount(seatCount, requested) {
  const count = Math.max(MIN_SEAT_COUNT, Math.min(MAX_SEAT_COUNT, Number(seatCount) || 4));
  if (count < 6) return 1;
  const n = Number(requested);
  if (n === 1 || n === 2) return n;
  return getDefaultUndercoverCount(count);
}

function formatAdapterTypeLabel(adapterType, hostId = '', kind = 'ai') {
  if (kind === 'human') return '人类玩家';
  const at = String(adapterType || '').trim().toLowerCase();
  const hid = String(hostId || '').trim().toLowerCase();
  if (hid === 'rule-bot' || at === 'rule-bot') return '规则机器人';
  if (at.includes('dsh')) return 'DSH';
  if (at.includes('copilot')) return 'Copilot';
  return at ? at.toUpperCase() : 'AI';
}

function formatSeatDisplayName(seat) {
  if (!seat) return '';
  if (seat.kind === 'human') return '人类玩家';
  const agentLabel = formatAdapterTypeLabel(seat.adapterType, seat.hostId, seat.kind);
  if (agentLabel === '规则机器人') return '规则机器人';
  const model = String(seat.model || '').trim();
  return model ? `${agentLabel} · ${model}` : agentLabel;
}

function formatSeatLabel(seat) {
  if (!seat) return '';
  const num = Number(seat.seatNumber) || 1;
  return `${num}号 · ${formatSeatDisplayName(seat)}`;
}

function extractAgentModels(agent) {
  if (!agent) return [];
  const rawList = Array.isArray(agent.availableModels) && agent.availableModels.length > 0
    ? agent.availableModels
    : (Array.isArray(agent.models) && agent.models.length > 0 ? agent.models : []);
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const id = String(item && typeof item === 'object' ? (item.id || item.name || '') : (item || '')).trim().slice(0, 80);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  const def = String(agent.defaultModel || '').trim().slice(0, 80);
  if (def && !seen.has(def)) {
    out.unshift(def);
  }
  return out;
}

function syncSeatEffectiveModel(game, seatId, effectiveModel) {
  const cleanModel = String(effectiveModel || '').trim().slice(0, 80);
  if (!cleanModel || cleanModel === 'rule-bot' || !game || !Array.isArray(game.seats)) {
    return false;
  }
  const seat = game.seats.find((s) => s && s.seatId === seatId);
  if (!seat || seat.kind === 'human' || seat.hostId === 'rule-bot' || seat.adapterType === 'rule-bot') {
    return false;
  }
  if (seat.model === cleanModel) return false;
  seat.model = cleanModel;
  seat.label = formatSeatLabel(seat);
  return true;
}

function randomInt(max) {
  if (max <= 1) return 0;
  return crypto.randomInt(0, max);
}

function shuffleArray(items) {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function pickWordPair(excludeWords = []) {
  const excluded = new Set(Array.isArray(excludeWords) ? excludeWords : []);
  const candidates = WORD_PAIRS.filter((p) => !excluded.has(p.civilianWord) && !excluded.has(p.undercoverWord));
  const pool = candidates.length > 0 ? candidates : WORD_PAIRS;
  const chosen = pool[randomInt(pool.length)];
  // Randomly swap civilian / undercover direction so players can't memorize which word is always undercover
  const swap = randomInt(2) === 1;
  return swap
    ? {
      category: chosen.category,
      civilianWord: chosen.undercoverWord,
      undercoverWord: chosen.civilianWord,
      clues: {
        civilian: chosen.clues.undercover.slice(),
        undercover: chosen.clues.civilian.slice(),
      },
    }
    : {
      category: chosen.category,
      civilianWord: chosen.civilianWord,
      undercoverWord: chosen.undercoverWord,
      clues: {
        civilian: chosen.clues.civilian.slice(),
        undercover: chosen.clues.undercover.slice(),
      },
    };
}

function pickRandomLineup({ availableAgents = [], aiCount = 4 } = {}) {
  const onlineAgents = (Array.isArray(availableAgents) ? availableAgents : [])
    .filter((a) => a && a.online && a.hostId && isHostExecutionHealthy(a, { requireSdk: true }));
  const personas = shuffleArray(GAME_PERSONAS);
  const chosen = [];

  if (onlineAgents.length === 0) {
    for (let i = 0; i < aiCount; i += 1) {
      const p = personas[i % personas.length];
      chosen.push({
        hostId: 'rule-bot',
        hostDisplayName: '规则机器人',
        adapterType: 'rule-bot',
        model: 'rule-bot',
        persona: p.name,
        personaHint: p.hint,
      });
    }
    return chosen;
  }

  const shuffledHosts = shuffleArray(onlineAgents).map((agent) => ({ ...agent, ...normalizeHostCapacity(agent) }));
  const usedModelCombos = new Set();
  for (let i = 0; i < aiCount; i += 1) {
    const agent = shuffledHosts.sort(compareHostCapacity)[0];
    const models = extractAgentModels(agent);
    let pickedModel = agent.defaultModel ? String(agent.defaultModel) : '';
    if (models.length > 0) {
      const freshModels = models.filter((m) => !usedModelCombos.has(`${agent.hostId}:${m}`));
      const pool = freshModels.length > 0 ? freshModels : models;
      pickedModel = pool[randomInt(pool.length)];
      usedModelCombos.add(`${agent.hostId}:${pickedModel}`);
    }
    const p = personas[i % personas.length];
    chosen.push({
      hostId: sanitizeId(agent.hostId),
      hostDisplayName: String(agent.displayName || agent.hostId).slice(0, 40),
      adapterType: String(agent.adapterType || 'copilot-cli'),
      model: String(pickedModel || '').slice(0, 80),
      persona: p.name,
      personaHint: p.hint,
    });
    agent.activeTurnsCount = (agent.activeTurnsCount ?? Number(agent.busy)) + 1;
  }
  return chosen;
}

function createUndercoverGame({
  gameId = '',
  gameNumber = 1,
  memberId = 'owner',
  memberDisplayName = '我',
  playMode = 'play',
  seatCount = 4,
  undercoverCount = null,
  lineupMode = 'random',
  customSeats = [],
  availableAgents = [],
  wordPair = null,
  excludeWords = [],
  undercoverIndex = null,
  undercoverIndices = null,
} = {}) {
  const mode = playMode === 'spectate' ? 'spectate' : 'play';
  const count = Math.max(MIN_SEAT_COUNT, Math.min(MAX_SEAT_COUNT, Number(seatCount) || 4));
  const resolvedUndercoverCount = normalizeUndercoverCount(count, undercoverCount);
  const aiCount = mode === 'play' ? count - 1 : count;
  const pair = wordPair && wordPair.civilianWord && wordPair.undercoverWord
    ? {
      category: String(wordPair.category || '词语'),
      civilianWord: String(wordPair.civilianWord),
      undercoverWord: String(wordPair.undercoverWord),
      isCustom: Boolean(wordPair.isCustom),
      clues: wordPair.clues || { civilian: [], undercover: [] },
    }
    : pickWordPair(excludeWords);

  const agentMap = new Map();
  for (const a of (Array.isArray(availableAgents) ? availableAgents : [])) {
    if (a && a.hostId) agentMap.set(sanitizeId(a.hostId), a);
  }

  let aiConfigs = [];
  if (lineupMode === 'custom' && Array.isArray(customSeats) && customSeats.length > 0) {
    const fallbackRandom = pickRandomLineup({ availableAgents, aiCount });
    const usedCustomModels = new Set();
    for (let i = 0; i < aiCount; i += 1) {
      const raw = customSeats[i] || {};
      const hid = sanitizeId(raw.hostId || '');
      const matched = hid && hid !== 'rule-bot' ? agentMap.get(hid) : null;
      const personaObj = GAME_PERSONAS.find((p) => p.name === raw.persona || p.id === raw.persona)
        || GAME_PERSONAS[i % GAME_PERSONAS.length];
      if (hid === 'rule-bot') {
        aiConfigs.push({
          hostId: 'rule-bot',
          hostDisplayName: '规则机器人',
          adapterType: 'rule-bot',
          model: 'rule-bot',
          persona: personaObj.name,
          personaHint: personaObj.hint,
        });
      } else if (matched) {
        let pickedModel = String(raw.model || '').trim().slice(0, 80);
        if (!pickedModel) {
          const models = extractAgentModels(matched);
          if (models.length > 0) {
            const fresh = models.filter((m) => !usedCustomModels.has(`${matched.hostId}:${m}`));
            pickedModel = fresh.length > 0 ? fresh[0] : models[i % models.length];
          } else {
            pickedModel = String(matched.defaultModel || '').trim().slice(0, 80);
          }
        }
        if (pickedModel) usedCustomModels.add(`${matched.hostId}:${pickedModel}`);
        aiConfigs.push({
          hostId: matched.hostId,
          hostDisplayName: String(matched.displayName || matched.hostId).slice(0, 40),
          adapterType: String(matched.adapterType || 'copilot-cli'),
          model: pickedModel,
          persona: personaObj.name,
          personaHint: personaObj.hint,
        });
      } else {
        aiConfigs.push(fallbackRandom[i]);
      }
    }
  } else {
    aiConfigs = pickRandomLineup({ availableAgents, aiCount });
  }

  const rawSeats = [];
  if (mode === 'play') {
    rawSeats.push({
      kind: 'human',
      hostId: '',
      hostDisplayName: String(memberDisplayName || '我').slice(0, 30),
      adapterType: 'human',
      model: '',
      persona: '人类玩家',
      personaHint: '',
    });
  }
  for (const cfg of aiConfigs) {
    rawSeats.push({
      kind: 'ai',
      ...cfg,
    });
  }

  const arranged = rawSeats;

  const undercoverSet = new Set();
  if (Array.isArray(undercoverIndices) && undercoverIndices.length > 0) {
    for (const idx of undercoverIndices) {
      if (Number.isInteger(idx) && idx >= 0 && idx < arranged.length) {
        undercoverSet.add(idx);
      }
    }
  } else if (Number.isInteger(undercoverIndex) && undercoverIndex >= 0 && undercoverIndex < arranged.length) {
    undercoverSet.add(undercoverIndex);
  }
  if (undercoverSet.size < resolvedUndercoverCount) {
    const remainingPool = shuffleArray(
      arranged.map((_, idx) => idx).filter((idx) => !undercoverSet.has(idx)),
    );
    for (const idx of remainingPool) {
      if (undercoverSet.size >= resolvedUndercoverCount) break;
      undercoverSet.add(idx);
    }
  }

  const usedVoices = new Set();
  const seats = arranged.map((s, idx) => {
    const isUndercover = undercoverSet.has(idx);
    const seatNumber = idx + 1;
    const seatObj = {
      seatId: `seat_${seatNumber}`,
      seatIndex: idx,
      seatNumber,
      label: '',
      kind: s.kind,
      hostId: s.hostId || '',
      hostDisplayName: s.hostDisplayName || '',
      adapterType: s.adapterType || '',
      model: s.model || '',
      persona: s.persona || '',
      personaHint: s.personaHint || '',
      voice: pickSeatVoice(s.persona, idx, usedVoices),
      role: isUndercover ? 'undercover' : 'civilian',
      word: isUndercover ? pair.undercoverWord : pair.civilianWord,
      alive: true,
      eliminatedRound: null,
    };
    seatObj.label = formatSeatLabel(seatObj);
    return seatObj;
  });

  const now = new Date().toISOString();
  const maxRounds = Math.max(DEFAULT_MAX_ROUNDS, seats.length + 2);
  return {
    gameId: sanitizeId(gameId) || `gm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    gameType: GAME_TYPES.UNDERCOVER,
    gameNumber: Math.max(1, Number(gameNumber) || 1),
    title: `谁是卧底 · 第 ${Math.max(1, Number(gameNumber) || 1)} 局`,
    memberId: sanitizeId(memberId, 'owner'),
    playMode: mode,
    lineupMode: lineupMode === 'custom' ? 'custom' : 'random',
    seatCount: seats.length,
    undercoverCount: undercoverSet.size,
    phase: GAME_PHASES.SPEAKING,
    round: 1,
    maxRounds,
    turnIndex: 0,
    wordPair: pair,
    seats,
    speeches: [],
    votes: {},
    pkState: null,
    roundResults: [],
    spectatorGuesses: {},
    winner: null,
    winReason: '',
    pendingTurn: null,
    paused: false,
    createdAt: now,
    updatedAt: now,
  };
}

function getAliveSeats(game) {
  return (Array.isArray(game && game.seats) ? game.seats : []).filter((s) => s && s.alive);
}

function getRoundSpeakingOrder(game) {
  const alive = getAliveSeats(game);
  if (alive.length <= 1) return alive;
  const roundNum = Math.max(1, Number(game && game.round) || 1);
  const offset = (roundNum - 1) % alive.length;
  if (offset === 0) return alive;
  return [...alive.slice(offset), ...alive.slice(0, offset)];
}

function getPkEligibleVoters(game) {
  if (!game || !game.pkState || !Array.isArray(game.pkState.candidates)) return [];
  const alive = getAliveSeats(game);
  const candidateSet = new Set(game.pkState.candidates);
  const nonCandidates = alive.filter((s) => !candidateSet.has(s.seatId));
  return nonCandidates.length > 0 ? nonCandidates : alive;
}

function getValidVoteTargetsForSeat(game, seatId) {
  if (!game || !seatId) return [];
  const me = (game.seats || []).find((s) => s && s.seatId === seatId);
  if (!me || !me.alive) return [];

  if (game.phase === GAME_PHASES.VOTING) {
    const roundVotes = (game.votes && game.votes[String(game.round)]) || {};
    if (roundVotes[me.seatId]) return [];
    return getAliveSeats(game)
      .filter((s) => s.seatId !== me.seatId)
      .map((s) => ({ seatId: s.seatId, label: s.label }));
  }

  if (game.phase === GAME_PHASES.PK_VOTING && game.pkState && Array.isArray(game.pkState.candidates)) {
    const pkVotes = game.pkState.votes || {};
    if (pkVotes[me.seatId]) return [];
    const eligibleVoters = getPkEligibleVoters(game);
    if (!eligibleVoters.some((s) => s.seatId === me.seatId)) return [];
    const candidateSet = new Set(game.pkState.candidates);
    return getAliveSeats(game)
      .filter((s) => candidateSet.has(s.seatId) && s.seatId !== me.seatId)
      .map((s) => ({ seatId: s.seatId, label: s.label }));
  }

  return [];
}

function getCurrentSpeakerSeat(game) {
  if (!game) return null;
  if (game.phase === GAME_PHASES.SPEAKING) {
    const order = getRoundSpeakingOrder(game);
    if (order.length === 0) return null;
    const idx = Number(game.turnIndex || 0);
    if (idx < 0 || idx >= order.length) return null;
    return order[idx];
  }
  if (game.phase === GAME_PHASES.PK_SPEAKING && game.pkState && Array.isArray(game.pkState.candidates)) {
    const idx = Number(game.pkState.turnIndex || 0);
    const cid = game.pkState.candidates[idx];
    if (!cid) return null;
    return (game.seats || []).find((s) => s && s.seatId === cid && s.alive) || null;
  }
  return null;
}

function getNextPendingVoterSeat(game) {
  if (!game) return null;
  if (game.phase === GAME_PHASES.VOTING) {
    const roundVotes = (game.votes && game.votes[String(game.round)]) || {};
    const alive = getAliveSeats(game);
    return alive.find((s) => !roundVotes[s.seatId]) || null;
  }
  if (game.phase === GAME_PHASES.PK_VOTING && game.pkState) {
    const pkVotes = game.pkState.votes || {};
    const eligible = getPkEligibleVoters(game);
    return eligible.find((s) => !pkVotes[s.seatId]) || null;
  }
  return null;
}

function getNextActionableSeat(game) {
  if (!game) return null;
  if (game.phase === GAME_PHASES.SPEAKING || game.phase === GAME_PHASES.PK_SPEAKING) {
    return getCurrentSpeakerSeat(game);
  }
  if (game.phase === GAME_PHASES.VOTING || game.phase === GAME_PHASES.PK_VOTING) {
    return getNextPendingVoterSeat(game);
  }
  return null;
}

function sanitizeSpeechText(rawText) {
  const cleaned = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, MAX_SPEECH_CHARS);
}

function sanitizeThoughtText(rawText) {
  const cleaned = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, MAX_THOUGHT_CHARS);
}

const DUPLICATE_FILLER_PREFIXES = Object.freeze([
  '先声明我可不是卧底',
  '先声明我不是卧底',
  '听好了啊我这个东西',
  '听好了啊',
  '我觉得大概是',
  '从特征来看',
  '说白了就是',
  '我这个东西',
  '我拿到的这个',
  '我拿到的是',
  '我这个词是',
  '我这个词',
  '老实说',
  '其实吧',
  '我觉得',
  '我认为',
  '这个东西',
  '它就是',
  '就是',
]);

function normalizeSpeechForDuplicateCheck(rawText) {
  let norm = String(rawText || '')
    .toLowerCase()
    .replace(/[\s，。！？、；：“”‘’"'（）()【】[\]《》<>.,!?;:~—…\-·`]+/g, '');
  if (!norm) return '';
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of DUPLICATE_FILLER_PREFIXES) {
      if (norm.startsWith(prefix) && norm.length > prefix.length) {
        norm = norm.slice(prefix.length);
        changed = true;
        break;
      }
    }
  }
  return norm;
}

function buildCharBigrams(str) {
  const set = new Set();
  if (!str || str.length < 2) {
    if (str) set.add(str);
    return set;
  }
  for (let i = 0; i < str.length - 1; i += 1) {
    set.add(str.slice(i, i + 2));
  }
  return set;
}

function computeBigramJaccard(a, b) {
  const setA = buildCharBigrams(a);
  const setB = buildCharBigrams(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const bg of setA) {
    if (setB.has(bg)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function detectDuplicateSpeech(game, text) {
  const normNew = normalizeSpeechForDuplicateCheck(text);
  if (!normNew) return { isDuplicate: false, similarity: 0, matchedSpeech: null };
  const speeches = (game && Array.isArray(game.speeches)) ? game.speeches : [];
  for (const sp of speeches) {
    if (!sp || !sp.text) continue;
    const normOld = normalizeSpeechForDuplicateCheck(sp.text);
    if (!normOld) continue;
    if (normNew === normOld) {
      return { isDuplicate: true, similarity: 1, matchedSpeech: sp };
    }
    const minLen = Math.min(normNew.length, normOld.length);
    if (minLen >= 5 && (normNew.includes(normOld) || normOld.includes(normNew))) {
      return { isDuplicate: true, similarity: 1, matchedSpeech: sp };
    }
    const similarity = computeBigramJaccard(normNew, normOld);
    if (similarity >= 0.68) {
      return { isDuplicate: true, similarity, matchedSpeech: sp };
    }
  }
  return { isDuplicate: false, similarity: 0, matchedSpeech: null };
}

function containsSecretWordViolation(text, seatWord) {
  const cleanWord = String(seatWord || '').replace(/\s+/g, '').trim().toLowerCase();
  if (!cleanWord) return false;
  const cleanText = String(text || '').replace(/\s+/g, '').trim().toLowerCase();
  if (!cleanText) return false;
  return cleanText.includes(cleanWord);
}

function submitSpeech(game, seatId, { text, thought = '', source = 'human', model = '', fallbackReason = '' } = {}) {
  const isNormalSpeaking = game && game.phase === GAME_PHASES.SPEAKING;
  const isPkSpeaking = game && game.phase === GAME_PHASES.PK_SPEAKING;
  if (!isNormalSpeaking && !isPkSpeaking) {
    return { ok: false, code: 'INVALID_PHASE', error: '当前不是发言阶段。' };
  }
  const expected = getCurrentSpeakerSeat(game);
  if (!expected || expected.seatId !== seatId) {
    return { ok: false, code: 'NOT_YOUR_TURN', error: '还没轮到该座位发言。' };
  }
  const cleanText = sanitizeSpeechText(text);
  if (!cleanText) {
    return { ok: false, code: 'EMPTY_SPEECH', error: '发言内容不能为空。' };
  }

  if (String(source || 'human') === 'human') {
    if (containsSecretWordViolation(cleanText, expected.word)) {
      return { ok: false, code: 'SECRET_WORD_LEAKED', error: '发言中不能直接说出你的秘密词语，请换一种方式描述。' };
    }
    const dupCheck = detectDuplicateSpeech(game, cleanText);
    if (dupCheck.isDuplicate) {
      return { ok: false, code: 'DUPLICATE_SPEECH', error: '这句话与本局已有发言重复，请换一个全新观察角度描述。' };
    }
  }

  const now = new Date().toISOString();
  game.speeches.push({
    id: `sp_${game.round}_${isPkSpeaking ? 'pk_' : ''}${expected.seatId}_${Date.now()}`,
    round: game.round,
    isPk: Boolean(isPkSpeaking),
    seatId: expected.seatId,
    seatNumber: expected.seatNumber,
    seatLabel: expected.label,
    text: cleanText,
    thought: sanitizeThoughtText(thought),
    source: String(source || 'human'),
    model: String(model || expected.model || ''),
    hostId: expected.hostId || '',
    ...(fallbackReason ? { fallbackReason: String(fallbackReason).slice(0, 120) } : {}),
    createdAt: now,
  });

  if (isPkSpeaking) {
    game.pkState.speechesCount = Number(game.pkState.speechesCount || 0) + 1;
    const nextPkTurn = Number(game.pkState.turnIndex || 0) + 1;
    if (nextPkTurn >= game.pkState.candidates.length) {
      game.pkState.turnIndex = 0;
      game.pkState.votes = {};
      game.phase = GAME_PHASES.PK_VOTING;
    } else {
      game.pkState.turnIndex = nextPkTurn;
    }
  } else {
    const alive = getAliveSeats(game);
    const nextTurn = Number(game.turnIndex || 0) + 1;
    if (nextTurn >= alive.length) {
      game.turnIndex = 0;
      game.phase = GAME_PHASES.VOTING;
      if (!game.votes[String(game.round)]) {
        game.votes[String(game.round)] = {};
      }
    } else {
      game.turnIndex = nextTurn;
    }
  }
  game.pendingTurn = null;
  game.updatedAt = now;
  return { ok: true, game };
}

function applyPostEliminationPhase(game, eliminatedSeat, now) {
  const remainingAlive = getAliveSeats(game);
  const aliveUndercovers = remainingAlive.filter((s) => s.role === 'undercover');
  const aliveCivilians = remainingAlive.filter((s) => s.role !== 'undercover');
  const totalUndercovers = game.seats.filter((s) => s.role === 'undercover').length;

  if (aliveUndercovers.length === 0) {
    game.phase = GAME_PHASES.FINISHED;
    game.winner = 'civilian';
    game.winReason = totalUndercovers > 1
      ? `所有 ${totalUndercovers} 名卧底均已被投出，平民阵营获胜！`
      : `卧底 ${eliminatedSeat ? eliminatedSeat.label : ''} 已被投出，平民阵营获胜！`;
  } else if (
    aliveUndercovers.length >= aliveCivilians.length
    || remainingAlive.length <= aliveUndercovers.length * 2
  ) {
    const spyLabels = aliveUndercovers.map((s) => s.label).join('、');
    game.phase = GAME_PHASES.FINISHED;
    game.winner = 'undercover';
    game.winReason = `场上仅剩 ${remainingAlive.length} 人（卧底 ${aliveUndercovers.length} 人 vs 平民 ${aliveCivilians.length} 人），卧底 ${spyLabels} 获胜！`;
  } else if (game.round >= Number(game.maxRounds || DEFAULT_MAX_ROUNDS)) {
    const spyLabels = aliveUndercovers.map((s) => s.label).join('、');
    game.phase = GAME_PHASES.FINISHED;
    game.winner = 'undercover';
    game.winReason = `已达最大回合数（${game.maxRounds} 轮），卧底 ${spyLabels} 成功潜伏到底，卧底获胜！`;
  } else {
    game.phase = GAME_PHASES.REVEAL_VOTE;
  }
  game.pendingTurn = null;
  game.updatedAt = now;
}

function resolveRoundVotes(game) {
  const roundKey = String(game.round);
  const roundVotes = (game.votes && game.votes[roundKey]) || {};
  const alive = getAliveSeats(game);
  const tally = {};
  for (const s of alive) tally[s.seatId] = 0;
  for (const v of Object.values(roundVotes)) {
    if (v && v.targetSeatId && Object.prototype.hasOwnProperty.call(tally, v.targetSeatId)) {
      tally[v.targetSeatId] += 1;
    }
  }

  let maxVotes = 0;
  let topSeats = [];
  for (const [sid, count] of Object.entries(tally)) {
    if (count > maxVotes) {
      maxVotes = count;
      topSeats = [sid];
    } else if (count === maxVotes && count > 0) {
      topSeats.push(sid);
    }
  }

  const now = new Date().toISOString();
  const votesDetail = Object.entries(roundVotes).map(([voterSeatId, info]) => ({
    voterSeatId,
    targetSeatId: info.targetSeatId,
    thought: info.thought || '',
    source: info.source || 'agent',
  }));

  // Tie with 2+ top candidates -> enter PK_SPEAKING -> PK_VOTING instead of skipping the round
  if (topSeats.length > 1 && maxVotes > 0) {
    const candidateLabels = topSeats
      .map((sid) => {
        const s = game.seats.find((item) => item.seatId === sid);
        return s ? s.label : sid;
      })
      .join('、');
    game.pkState = {
      round: game.round,
      candidates: topSeats.slice(),
      turnIndex: 0,
      speechesCount: 0,
      votes: {},
      initialTally: tally,
      initialVotesDetail: votesDetail,
      tieSummary: `第 ${game.round} 轮平票（${candidateLabels} 各获 ${maxVotes} 票），进入平票 PK！`,
    };
    game.phase = GAME_PHASES.PK_SPEAKING;
    game.pendingTurn = null;
    game.updatedAt = now;
    return game;
  }

  let eliminatedSeat = null;
  let isTie = false;
  if (topSeats.length === 1 && maxVotes > 0) {
    eliminatedSeat = game.seats.find((s) => s.seatId === topSeats[0]) || null;
    if (eliminatedSeat) {
      eliminatedSeat.alive = false;
      eliminatedSeat.eliminatedRound = game.round;
    }
  } else {
    isTie = true;
  }

  const summary = eliminatedSeat
    ? `第 ${game.round} 轮揭票：${eliminatedSeat.label} 获 ${maxVotes} 票出局！`
    : `第 ${game.round} 轮平票（最高 ${maxVotes} 票），无人出局，进入下一轮！`;

  game.roundResults.push({
    round: game.round,
    tally,
    votesDetail,
    eliminatedSeatId: eliminatedSeat ? eliminatedSeat.seatId : null,
    eliminatedSeatLabel: eliminatedSeat ? eliminatedSeat.label : '',
    isTie,
    summary,
    createdAt: now,
  });

  applyPostEliminationPhase(game, eliminatedSeat, now);
  return game;
}

function resolvePkVotes(game) {
  const pk = game.pkState;
  if (!pk || !Array.isArray(pk.candidates)) return game;
  const pkVotes = pk.votes || {};
  const tally = {};
  for (const cid of pk.candidates) tally[cid] = 0;
  for (const v of Object.values(pkVotes)) {
    if (v && v.targetSeatId && Object.prototype.hasOwnProperty.call(tally, v.targetSeatId)) {
      tally[v.targetSeatId] += 1;
    }
  }

  let maxVotes = 0;
  let topSeats = [];
  for (const [sid, count] of Object.entries(tally)) {
    if (count > maxVotes) {
      maxVotes = count;
      topSeats = [sid];
    } else if (count === maxVotes && count > 0) {
      topSeats.push(sid);
    }
  }

  const now = new Date().toISOString();
  let eliminatedSeat = null;
  let isTie = false;
  if (topSeats.length === 1 && maxVotes > 0) {
    eliminatedSeat = game.seats.find((s) => s.seatId === topSeats[0]) || null;
    if (eliminatedSeat) {
      eliminatedSeat.alive = false;
      eliminatedSeat.eliminatedRound = game.round;
    }
  } else {
    isTie = true;
  }

  const pkVotesDetail = Object.entries(pkVotes).map(([voterSeatId, info]) => ({
    voterSeatId,
    targetSeatId: info.targetSeatId,
    thought: info.thought || '',
    source: info.source || 'agent',
  }));

  const summary = eliminatedSeat
    ? `第 ${game.round} 轮平票 PK 揭票：${eliminatedSeat.label} 获 ${maxVotes} 票出局！`
    : `第 ${game.round} 轮平票 PK 后仍打平（最高 ${maxVotes} 票），本轮无人出局，进入下一轮！`;

  game.roundResults.push({
    round: game.round,
    tally,
    votesDetail: pkVotesDetail,
    eliminatedSeatId: eliminatedSeat ? eliminatedSeat.seatId : null,
    eliminatedSeatLabel: eliminatedSeat ? eliminatedSeat.label : '',
    isTie,
    summary,
    pk: {
      candidates: pk.candidates.slice(),
      tally,
      votesDetail: pkVotesDetail,
      initialTally: pk.initialTally || {},
      initialVotesDetail: pk.initialVotesDetail || [],
      tieSummary: pk.tieSummary || '',
    },
    createdAt: now,
  });

  game.pkState = null;
  applyPostEliminationPhase(game, eliminatedSeat, now);
  return game;
}

function submitVote(game, voterSeatId, { targetSeatId, thought = '', source = 'human', fallbackReason = '' } = {}) {
  const isNormalVoting = game && game.phase === GAME_PHASES.VOTING;
  const isPkVoting = game && game.phase === GAME_PHASES.PK_VOTING && game.pkState;
  if (!isNormalVoting && !isPkVoting) {
    return { ok: false, code: 'INVALID_PHASE', error: '当前不是投票阶段。' };
  }
  const voter = game.seats.find((s) => s.seatId === voterSeatId);
  if (!voter || !voter.alive) {
    return { ok: false, code: 'INVALID_VOTER', error: '无效或已出局的投票座位。' };
  }
  const target = game.seats.find((s) => s.seatId === targetSeatId);
  if (!target || !target.alive) {
    return { ok: false, code: 'INVALID_TARGET', error: '投票目标无效或已出局。' };
  }
  if (target.seatId === voter.seatId) {
    return { ok: false, code: 'SELF_VOTE_FORBIDDEN', error: '不能投票给自己。' };
  }

  const now = new Date().toISOString();

  if (isPkVoting) {
    const eligibleVoters = getPkEligibleVoters(game);
    if (!eligibleVoters.some((s) => s.seatId === voter.seatId)) {
      return { ok: false, code: 'INVALID_VOTER', error: '平票候选人在本轮 PK 投票中不参与投票。' };
    }
    if (!game.pkState.candidates.includes(target.seatId)) {
      return { ok: false, code: 'INVALID_TARGET', error: '平票 PK 只能投票给平票候选人。' };
    }
    if (!game.pkState.votes || typeof game.pkState.votes !== 'object') {
      game.pkState.votes = {};
    }
    if (game.pkState.votes[voter.seatId]) {
      return { ok: false, code: 'DUPLICATE_VOTE', error: '本轮 PK 已经投过票，不可重复投票。' };
    }
    game.pkState.votes[voter.seatId] = {
      targetSeatId: target.seatId,
      thought: sanitizeThoughtText(thought),
      source: String(source || 'human'),
      ...(fallbackReason ? { fallbackReason: String(fallbackReason).slice(0, 120) } : {}),
      createdAt: now,
    };
    game.pendingTurn = null;
    game.updatedAt = now;

    const allPkVoted = eligibleVoters.every((s) => Boolean(game.pkState.votes[s.seatId]));
    if (allPkVoted) {
      resolvePkVotes(game);
    }
    return { ok: true, game };
  }

  const roundKey = String(game.round);
  if (!game.votes[roundKey]) game.votes[roundKey] = {};
  if (game.votes[roundKey][voter.seatId]) {
    return { ok: false, code: 'DUPLICATE_VOTE', error: '本轮已经投过票，不可重复投票。' };
  }

  game.votes[roundKey][voter.seatId] = {
    targetSeatId: target.seatId,
    thought: sanitizeThoughtText(thought),
    source: String(source || 'human'),
    ...(fallbackReason ? { fallbackReason: String(fallbackReason).slice(0, 120) } : {}),
    createdAt: now,
  };
  game.pendingTurn = null;
  game.updatedAt = now;

  const alive = getAliveSeats(game);
  const allVoted = alive.every((s) => Boolean(game.votes[roundKey][s.seatId]));
  if (allVoted) {
    resolveRoundVotes(game);
  }
  return { ok: true, game };
}

function advanceFromReveal(game) {
  if (!game || game.phase !== GAME_PHASES.REVEAL_VOTE) {
    return { ok: false, code: 'INVALID_PHASE', error: '当前不在揭票过渡阶段。' };
  }
  game.round += 1;
  game.turnIndex = 0;
  game.phase = GAME_PHASES.SPEAKING;
  game.pendingTurn = null;
  game.updatedAt = new Date().toISOString();
  return { ok: true, game };
}

function submitSpectatorGuess(game, memberId, targetSeatId) {
  if (!game) return { ok: false, code: 'NOT_FOUND', error: '对局不存在。' };
  if (game.phase === GAME_PHASES.FINISHED) {
    return { ok: false, code: 'GAME_FINISHED', error: '对局已结束，无法修改猜测。' };
  }
  const target = game.seats.find((s) => s.seatId === targetSeatId);
  if (!target) {
    return { ok: false, code: 'INVALID_TARGET', error: '猜测的座位不存在。' };
  }
  const mid = sanitizeId(memberId, 'owner');
  if (!game.spectatorGuesses || typeof game.spectatorGuesses !== 'object') {
    game.spectatorGuesses = {};
  }
  const now = new Date().toISOString();
  game.spectatorGuesses[mid] = {
    targetSeatId: target.seatId,
    targetSeatLabel: target.label,
    round: game.round,
    updatedAt: now,
  };
  game.updatedAt = now;
  return { ok: true, game };
}

function switchHumanToSpectate(game, { availableAgents = [] } = {}) {
  if (!game) return { ok: false, code: 'NOT_FOUND', error: '对局不存在。' };
  const humanSeat = game.seats.find((s) => s.kind === 'human');
  if (humanSeat) {
    const onlineAgents = (Array.isArray(availableAgents) ? availableAgents : [])
      .filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot' && isHostExecutionHealthy(a, { requireSdk: true }))
      .sort(compareHostCapacity);
    const usedCombos = new Set(
      game.seats
        .filter((s) => s && s !== humanSeat && s.kind === 'ai' && s.hostId && s.model)
        .map((s) => `${sanitizeId(s.hostId)}:${s.model}`),
    );
    const usedPersonas = new Set(
      game.seats
        .filter((s) => s && s !== humanSeat && s.kind === 'ai' && s.persona)
        .map((s) => s.persona),
    );
    const personaObj = GAME_PERSONAS.find((p) => !usedPersonas.has(p.name))
      || GAME_PERSONAS[Math.max(0, Number(humanSeat.seatIndex) || 0) % GAME_PERSONAS.length];

    if (onlineAgents.length > 0) {
      let chosenAgent = onlineAgents[0];
      let chosenModel = '';
      for (const agent of onlineAgents) {
        if (compareHostCapacity(agent, onlineAgents[0]) !== 0) break;
        const models = extractAgentModels(agent);
        const fresh = models.find((m) => !usedCombos.has(`${sanitizeId(agent.hostId)}:${m}`));
        if (fresh) {
          chosenAgent = agent;
          chosenModel = fresh;
          break;
        }
      }
      if (!chosenModel) {
        const models = extractAgentModels(chosenAgent);
        chosenModel = models[0] || String(chosenAgent.defaultModel || '').trim().slice(0, 80);
      }
      humanSeat.kind = 'ai';
      humanSeat.hostId = sanitizeId(chosenAgent.hostId);
      humanSeat.hostDisplayName = String(chosenAgent.displayName || chosenAgent.hostId).slice(0, 40);
      humanSeat.adapterType = String(chosenAgent.adapterType || 'copilot-cli');
      humanSeat.model = String(chosenModel || '').slice(0, 80);
      humanSeat.persona = personaObj.name;
      humanSeat.personaHint = personaObj.hint;
      humanSeat.label = formatSeatLabel(humanSeat);
    } else {
      humanSeat.kind = 'ai';
      humanSeat.hostId = 'rule-bot';
      humanSeat.hostDisplayName = `${humanSeat.hostDisplayName} (托管)`;
      humanSeat.adapterType = 'rule-bot';
      humanSeat.model = 'rule-bot';
      humanSeat.persona = '托管机器人';
      humanSeat.personaHint = '';
      humanSeat.label = formatSeatLabel(humanSeat);
    }
  }
  game.playMode = 'spectate';
  game.updatedAt = new Date().toISOString();
  return { ok: true, game };
}

function takeOverSeatAsHuman(game, { seatId = '', memberDisplayName = '我' } = {}) {
  if (!game) return { ok: false, code: 'NOT_FOUND', error: '对局不存在。' };
  if (game.phase === GAME_PHASES.FINISHED) {
    return { ok: false, code: 'GAME_FINISHED', error: '对局已结束，无法接管席位。' };
  }
  const existingHuman = game.seats.find((s) => s.kind === 'human');
  if (existingHuman) {
    return { ok: false, code: 'ALREADY_HUMAN_PLAYER', error: '当前已在人类参战模式中。' };
  }
  const cleanSeatId = sanitizeId(seatId || '');
  const target = cleanSeatId
    ? game.seats.find((s) => s.seatId === cleanSeatId && s.kind === 'ai' && s.alive)
    : game.seats.find((s) => s.kind === 'ai' && s.alive);
  if (!target) {
    return { ok: false, code: 'INVALID_SEAT', error: '没有可接管的存活 AI 席位。' };
  }

  target.kind = 'human';
  target.hostId = '';
  target.hostDisplayName = String(memberDisplayName || '我').slice(0, 30);
  target.adapterType = 'human';
  target.model = '';
  target.persona = '人类玩家';
  target.personaHint = '';
  target.label = formatSeatLabel(target);
  game.playMode = 'play';
  game.updatedAt = new Date().toISOString();
  return { ok: true, game, seat: target };
}

/**
 * HARD SERVER-SIDE VIEW PROJECTION FOR AN INDIVIDUAL PLAYER (Human or AI).
 * Never includes other players' words, roles, wordPair, other AI thoughts,
 * or spectator guesses/chatter.
 */
function projectPlayerView(game, seatId) {
  const me = game.seats.find((s) => s.seatId === seatId);
  if (!me) return null;
  const isFinished = game.phase === GAME_PHASES.FINISHED;
  const roundVotes = (game.votes && game.votes[String(game.round)]) || {};
  const pkVotes = (game.pkState && game.pkState.votes) || {};
  const activeVotes = game.phase === GAME_PHASES.PK_VOTING ? pkVotes : roundVotes;
  const currentSpeaker = getCurrentSpeakerSeat(game);
  const myVoted = Boolean(activeVotes[me.seatId]);
  const validVoteTargets = getValidVoteTargetsForSeat(game, me.seatId);
  const pkCandidates = game.pkState && Array.isArray(game.pkState.candidates)
    ? game.pkState.candidates.slice()
    : [];

  return {
    gameId: game.gameId,
    gameType: game.gameType,
    gameNumber: game.gameNumber,
    title: game.title,
    phase: game.phase,
    round: game.round,
    maxRounds: game.maxRounds,
    pkCandidates,
    mySeat: {
      seatId: me.seatId,
      seatNumber: me.seatNumber,
      label: me.label,
      alive: me.alive,
      word: me.word,
      persona: me.persona,
      personaHint: me.personaHint,
      ...(isFinished ? { role: me.role } : {}),
    },
    seats: game.seats.map((s) => ({
      seatId: s.seatId,
      seatNumber: s.seatNumber,
      label: s.label,
      kind: s.kind,
      hostDisplayName: s.hostDisplayName,
      adapterType: s.adapterType,
      model: s.model,
      persona: s.persona,
      alive: s.alive,
      eliminatedRound: s.eliminatedRound,
      ...(isFinished ? { role: s.role, word: s.word } : {}),
    })),
    currentSpeakerSeatId: currentSpeaker ? currentSpeaker.seatId : null,
    speeches: game.speeches.map((sp) => ({
      id: sp.id,
      round: sp.round,
      isPk: Boolean(sp.isPk),
      seatId: sp.seatId,
      seatNumber: sp.seatNumber,
      seatLabel: sp.seatLabel,
      text: sp.text,
      source: sp.source,
      createdAt: sp.createdAt,
      ...(isFinished ? { thought: sp.thought } : {}),
    })),
    votedSeatIds: (game.phase === GAME_PHASES.VOTING || game.phase === GAME_PHASES.PK_VOTING)
      ? Object.keys(activeVotes)
      : [],
    roundResults: game.roundResults.map((rr) => ({
      round: rr.round,
      tally: rr.tally,
      eliminatedSeatId: rr.eliminatedSeatId,
      eliminatedSeatLabel: rr.eliminatedSeatLabel,
      isTie: rr.isTie,
      summary: rr.summary,
      votesDetail: (rr.votesDetail || []).map((v) => ({
        voterSeatId: v.voterSeatId,
        targetSeatId: v.targetSeatId,
        ...(isFinished ? { thought: v.thought } : {}),
      })),
    })),
    allowedActions: {
      canSpeak: (game.phase === GAME_PHASES.SPEAKING || game.phase === GAME_PHASES.PK_SPEAKING)
        && me.alive
        && Boolean(currentSpeaker && currentSpeaker.seatId === me.seatId),
      canVote: (game.phase === GAME_PHASES.VOTING || game.phase === GAME_PHASES.PK_VOTING)
        && me.alive
        && !myVoted
        && validVoteTargets.length > 0,
      validVoteTargets,
    },
    ...(isFinished ? {
      winner: game.winner,
      winReason: game.winReason,
      wordPair: {
        category: game.wordPair.category,
        civilianWord: game.wordPair.civilianWord,
        undercoverWord: game.wordPair.undercoverWord,
      },
    } : {}),
  };
}

/**
 * HARD SERVER-SIDE VIEW PROJECTION FOR WEB CLIENTS (Human Player or Spectator).
 * - Active human player (unfinished): strict player projection, NO god mode allowed.
 * - Blind spectator (unfinished): ZERO secret words, ZERO roles, ZERO AI thoughts.
 * - God spectator (unfinished, non-player only): full secret words, roles, and AI thoughts.
 * - Finished game: full side-by-side post-game replay + spectator guess evaluation.
 */
function projectGameView(game, { viewerMemberId = '', viewMode = 'auto' } = {}) {
  const isFinished = game.phase === GAME_PHASES.FINISHED;
  const humanSeat = game.seats.find((s) => s.kind === 'human') || null;
  const isActiveHumanPlayer = Boolean(
    game.playMode === 'play'
    && humanSeat
    && (!viewerMemberId || sanitizeId(viewerMemberId) === sanitizeId(game.memberId)),
  );

  // Active human players CANNOT peek god mode before the game ends
  let effectiveViewMode = 'blind';
  if (isFinished) {
    effectiveViewMode = 'finished';
  } else if (isActiveHumanPlayer) {
    effectiveViewMode = 'player';
  } else if (String(viewMode || '').toLowerCase() === 'god') {
    effectiveViewMode = 'god';
  } else {
    effectiveViewMode = 'blind';
  }

  const revealSecrets = effectiveViewMode === 'god' || effectiveViewMode === 'finished';
  const roundVotes = (game.votes && game.votes[String(game.round)]) || {};
  const pkVotes = (game.pkState && game.pkState.votes) || {};
  const activeVotes = game.phase === GAME_PHASES.PK_VOTING ? pkVotes : roundVotes;
  const pkCandidates = game.pkState && Array.isArray(game.pkState.candidates)
    ? game.pkState.candidates.slice()
    : [];
  const currentSpeaker = getCurrentSpeakerSeat(game);
  const nextVoter = getNextPendingVoterSeat(game);
  const nextActionable = getNextActionableSeat(game);

  const mid = sanitizeId(viewerMemberId || game.memberId, 'owner');
  const myGuess = (game.spectatorGuesses && game.spectatorGuesses[mid]) || null;
  const spySeats = game.seats.filter((s) => s.role === 'undercover');
  const spySeat = spySeats[0] || null;
  const effectiveUndercoverCount = Number(game.undercoverCount) || spySeats.length || 1;

  let guessResult = null;
  if (isFinished && myGuess && spySeat) {
    guessResult = {
      targetSeatId: myGuess.targetSeatId,
      targetSeatLabel: myGuess.targetSeatLabel,
      round: myGuess.round,
      correct: spySeats.some((s) => s.seatId === myGuess.targetSeatId),
      actualUndercoverSeatId: spySeat.seatId,
      actualUndercoverSeatIds: spySeats.map((s) => s.seatId),
      actualUndercoverLabel: spySeats.map((s) => s.label).join('、'),
    };
  }

  const seatVoiceMap = new Map();
  const seats = game.seats.map((s, idx) => {
    const isMyHumanSeat = isActiveHumanPlayer && humanSeat && s.seatId === humanSeat.seatId;
    const voice = s.voice || SEAT_VOICE_POOL[idx % SEAT_VOICE_POOL.length];
    seatVoiceMap.set(s.seatId, voice);
    return {
      seatId: s.seatId,
      seatNumber: s.seatNumber,
      label: s.label,
      kind: s.kind,
      hostId: s.hostId,
      hostDisplayName: s.hostDisplayName,
      adapterType: s.adapterType,
      model: s.model,
      persona: s.persona,
      voice,
      alive: s.alive,
      eliminatedRound: s.eliminatedRound,
      hasVotedThisRound: (game.phase === GAME_PHASES.VOTING || game.phase === GAME_PHASES.PK_VOTING)
        ? Boolean(activeVotes[s.seatId])
        : false,
      isPkCandidate: pkCandidates.includes(s.seatId),
      ...(isMyHumanSeat ? { isMe: true, word: s.word } : {}),
      ...(revealSecrets ? { role: s.role, word: s.word } : {}),
    };
  });

  const speeches = game.speeches.map((sp) => ({
    id: sp.id,
    round: sp.round,
    isPk: Boolean(sp.isPk),
    seatId: sp.seatId,
    seatNumber: sp.seatNumber,
    seatLabel: sp.seatLabel,
    voice: seatVoiceMap.get(sp.seatId) || MODERATOR_VOICE,
    text: sp.text,
    source: sp.source,
    model: sp.model,
    hostId: sp.hostId,
    ...(sp.fallbackReason ? { fallbackReason: sp.fallbackReason } : {}),
    createdAt: sp.createdAt,
    ...(revealSecrets && sp.thought ? { thought: sp.thought } : {}),
  }));

  const roundResults = game.roundResults.map((rr) => ({
    round: rr.round,
    tally: rr.tally,
    eliminatedSeatId: rr.eliminatedSeatId,
    eliminatedSeatLabel: rr.eliminatedSeatLabel,
    isTie: rr.isTie,
    summary: rr.summary,
    ...(rr.pk ? {
      pk: {
        candidates: rr.pk.candidates || [],
        tally: rr.pk.tally || {},
        tieSummary: rr.pk.tieSummary || '',
      },
    } : {}),
    votesDetail: (rr.votesDetail || []).map((v) => ({
      voterSeatId: v.voterSeatId,
      targetSeatId: v.targetSeatId,
      source: v.source,
      ...(revealSecrets && v.thought ? { thought: v.thought } : {}),
    })),
    createdAt: rr.createdAt,
  }));

  const validVoteTargets = (isActiveHumanPlayer && humanSeat && humanSeat.alive)
    ? getValidVoteTargetsForSeat(game, humanSeat.seatId)
    : [];

  const humanTurn = Boolean(
    isActiveHumanPlayer
    && humanSeat
    && humanSeat.alive
    && (
      ((game.phase === GAME_PHASES.SPEAKING || game.phase === GAME_PHASES.PK_SPEAKING)
        && currentSpeaker && currentSpeaker.seatId === humanSeat.seatId)
      || ((game.phase === GAME_PHASES.VOTING || game.phase === GAME_PHASES.PK_VOTING)
        && !activeVotes[humanSeat.seatId]
        && validVoteTargets.length > 0)
    ),
  );

  const replayBySeat = isFinished
    ? game.seats.map((s) => ({
      seatId: s.seatId,
      seatNumber: s.seatNumber,
      label: s.label,
      kind: s.kind,
      hostId: s.hostId,
      hostDisplayName: s.hostDisplayName,
      adapterType: s.adapterType,
      model: s.model,
      persona: s.persona,
      role: s.role,
      word: s.word,
      alive: s.alive,
      eliminatedRound: s.eliminatedRound,
      speeches: game.speeches
        .filter((sp) => sp.seatId === s.seatId)
        .map((sp) => ({ round: sp.round, text: sp.text, thought: sp.thought || '', source: sp.source })),
    }))
    : null;

  return {
    gameId: game.gameId,
    gameType: game.gameType,
    gameNumber: game.gameNumber,
    title: game.title,
    playMode: game.playMode,
    lineupMode: game.lineupMode,
    seatCount: game.seatCount,
    undercoverCount: effectiveUndercoverCount,
    isCustomWord: Boolean(game.wordPair && game.wordPair.isCustom),
    viewMode: effectiveViewMode,
    canToggleGodView: !isActiveHumanPlayer && !isFinished,
    phase: game.phase,
    round: game.round,
    maxRounds: game.maxRounds,
    pkCandidates,
    pkState: game.pkState ? {
      round: game.pkState.round,
      candidates: pkCandidates,
      turnIndex: Number(game.pkState.turnIndex || 0),
      tieSummary: game.pkState.tieSummary || '',
    } : null,
    paused: Boolean(game.paused),
    seats,
    mySeatId: isActiveHumanPlayer && humanSeat ? humanSeat.seatId : null,
    myWord: isActiveHumanPlayer && humanSeat ? humanSeat.word : null,
    currentSpeakerSeatId: currentSpeaker ? currentSpeaker.seatId : null,
    nextVoterSeatId: nextVoter ? nextVoter.seatId : null,
    nextActionableSeatId: nextActionable ? nextActionable.seatId : null,
    isHumanTurn: humanTurn,
    canStepAi: !isFinished && !humanTurn,
    validVoteTargets,
    speeches,
    roundResults,
    pendingTurn: game.pendingTurn ? {
      seatId: game.pendingTurn.seatId,
      phase: game.pendingTurn.phase,
      hostId: game.pendingTurn.hostId,
      model: game.pendingTurn.model,
      startedAt: game.pendingTurn.startedAt,
    } : null,
    spectatorGuess: (!isActiveHumanPlayer && myGuess) ? myGuess : null,
    canSpectatorGuess: !isActiveHumanPlayer && !isFinished,
    ...(revealSecrets ? {
      wordPair: {
        category: game.wordPair.category,
        civilianWord: game.wordPair.civilianWord,
        undercoverWord: game.wordPair.undercoverWord,
      },
    } : {}),
    ...(isFinished ? {
      winner: game.winner,
      winReason: game.winReason,
      guessResult,
      replayBySeat,
    } : {}),
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
  };
}

function projectGameSummary(game) {
  const spyCount = Number(game.undercoverCount)
    || (Array.isArray(game.seats) ? game.seats.filter((s) => s && s.role === 'undercover').length : 1)
    || 1;
  return {
    gameId: game.gameId,
    gameType: game.gameType,
    gameNumber: game.gameNumber,
    title: game.title,
    playMode: game.playMode,
    lineupMode: game.lineupMode,
    seatCount: game.seatCount,
    undercoverCount: spyCount,
    phase: game.phase,
    round: game.round,
    winner: game.phase === GAME_PHASES.FINISHED ? game.winner : null,
    winReason: game.phase === GAME_PHASES.FINISHED ? game.winReason : '',
    seatLabels: (game.seats || []).map((s) => ({
      seatId: s.seatId,
      seatNumber: s.seatNumber,
      label: s.label,
      kind: s.kind,
      hostId: s.hostId,
      adapterType: s.adapterType,
      model: s.model,
      hostDisplayName: s.hostDisplayName,
    })),
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
  };
}

/**
 * Builds the isolated Agent prompt STRICTLY from `projectPlayerView(game, seatId)`.
 * Guarantees zero leakage of other seats' words, roles, thoughts, or spectator guesses.
 */
function buildAgentTurnPrompt(game, seatId, { retryHint = '' } = {}) {
  const view = projectPlayerView(game, seatId);
  if (!view) return null;

  const my = view.mySeat;
  const aliveList = view.seats
    .map((s) => `- ${s.seatId}（${s.label}${s.seatId === my.seatId ? ' · 你自己' : ''}，${s.alive ? '存活' : `第${s.eliminatedRound}轮已出局`}）`)
    .join('\n');

  const speechesText = view.speeches.length > 0
    ? view.speeches.map((sp) => `[第${sp.round}轮${sp.isPk ? '·平票PK' : ''}] ${sp.seatLabel}: ${sp.text}`).join('\n')
    : '（目前还没有人发言，你是本轮第一位发言）';

  const resultsText = view.roundResults.length > 0
    ? view.roundResults.map((rr) => `- ${rr.summary}`).join('\n')
    : '（尚无历史投票结果）';

  const undercoverNum = Number(game.undercoverCount)
    || game.seats.filter((s) => s && s.role === 'undercover').length
    || 1;
  const totalSeats = game.seats.length;
  const systemPrompt = [
    '你正在「Agent 游戏房」参加一局标准《谁是卧底》社交推理游戏。',
    `规则：场上共 ${totalSeats} 人，其中 ${undercoverNum} 人拿到相近的卧底词，其余 ${Math.max(1, totalSeats - undercoverNum)} 人拿到平民词。你只知道自己的词语，不知道自己是平民还是卧底。`,
    '铁律 1（严禁复读）：每轮必须提供全新的观察角度（如外观、口感/触感、保存/使用方式、常见场景、价格、反驳他人矛盾点等），绝对禁止重复或照搬自己或他人本局已说过的描述/同一特征点。',
    '铁律 2（严禁泄词）：绝对禁止直接说出秘密词本身，也不要直接拆出秘密词中的字。',
    '铁律 3（推理互动）：第 2 轮起鼓励结合前面玩家的矛盾点进行质疑、点名或自证，推进找卧底节奏。',
    `你的性格风格：${my.persona}（${my.personaHint || '自然口语交流'}）。`,
    '严禁调用任何工具、文件或外部检索；请只返回严格合法的 JSON 对象，不要附加多余解释。',
  ].join('\n');

  const retryBlock = retryHint
    ? ['', '【纠错重试提示（上一次输出未通过规则校验，请务必改正）】', String(retryHint).trim()]
    : [];

  if (view.phase === GAME_PHASES.SPEAKING || view.phase === GAME_PHASES.PK_SPEAKING) {
    const isPk = view.phase === GAME_PHASES.PK_SPEAKING;
    const taskLines = isPk
      ? [
        '【你的任务】你正在平票 PK 辩解中！必须用全新的差异化线索拉票自证（或指出另一位 PK 候选人的疑点），严禁重复你或他人之前的任何发言！',
      ]
      : [
        `【你的任务】轮到你发言了！请用 1~2 句自然口语从全新角度描述你的词语（${view.round >= 2 ? '第 2 轮起可以结合前面玩家的矛盾点进行质疑、点名或自证；' : ''}既让同伴懂，又别太明显暴露给卧底；严禁复读已有发言）。`,
      ];
    const prompt = [
      `【当前局势】第 ${view.round} 轮 · ${isPk ? '平票 PK 辩解阶段' : '轮流描述阶段'}`,
      `【你的座位】${my.seatId}（${my.label}）`,
      `【你的秘密词语】「${my.word}」（注意：绝对不要直接说出这个词语本身，也不要拆出词语里的字！）`,
      '',
      '【场上座位】',
      aliveList,
      '',
      '【公开历史发言（绝对禁止重复或照搬以下任何描述）】',
      speechesText,
      '',
      '【历史揭票】',
      resultsText,
      ...retryBlock,
      '',
      ...taskLines,
      '请严格只输出以下 JSON：',
      '{"thought":"你的简短内心推理（不超过60字，仅赛后复盘展示）","speech":"你的1~2句公开口语发言（不超过80字）"}',
    ].join('\n');
    return { systemPrompt, prompt, phase: view.phase, view };
  }

  if (view.phase === GAME_PHASES.VOTING || view.phase === GAME_PHASES.PK_VOTING) {
    const isPk = view.phase === GAME_PHASES.PK_VOTING;
    const targetsText = view.allowedActions.validVoteTargets
      .map((t) => `- ${t.seatId}（${t.label}）`)
      .join('\n');
    const prompt = [
      `【当前局势】第 ${view.round} 轮 · ${isPk ? '平票 PK 重投阶段' : '密封投票阶段'}`,
      `【你的座位】${my.seatId}（${my.label}）`,
      `【你的秘密词语】「${my.word}」`,
      '',
      '【公开历史发言】',
      speechesText,
      '',
      '【历史揭票】',
      resultsText,
      '',
      isPk
        ? '【平票 PK 重投：只能从以下平票候选人中选 1 位投出（不能投自己）】'
        : '【本轮可选投票目标（必须从中选一个 seatId，不能投自己）】',
      targetsText,
      ...retryBlock,
      '',
      isPk
        ? '【你的任务】结合平票候选人的 PK 辩解与历史发言，选出你认为最像卧底的 1 位投出。'
        : '【你的任务】分析谁的描述最不像和你有同一个词，投出你的一票。',
      '请严格只输出以下 JSON：',
      '{"thought":"你的简短投票推理（不超过60字，仅赛后复盘展示）","targetSeatId":"seat_x"}',
    ].join('\n');
    return { systemPrompt, prompt, phase: view.phase, view };
  }

  return null;
}

const GENERIC_FALLBACK_ANGLES = Object.freeze([
  '平时在超市或小店里挺容易买到',
  '大人小孩其实都比较熟悉它的样子',
  '不同品牌做出来的细节差别还挺明显的',
  '和某些相似物品比起来，它的用途更有针对性',
  '仔细想想，大家第一次接触它往往是在很生活化的场合',
  '如果要挑重点，它的质感和使用体验最有辨识度',
  '前面几位说得有点泛，我更看重它实际用起来的直观感受',
  '从保存和携带方便程度来看，它有自己很固定的习惯',
]);

function generateRuleBotAction(game, seatId) {
  const view = projectPlayerView(game, seatId);
  if (!view) return null;
  const seat = game.seats.find((s) => s.seatId === seatId);
  const myWord = view.mySeat.word;

  if (view.phase === GAME_PHASES.SPEAKING || view.phase === GAME_PHASES.PK_SPEAKING) {
    const clueBank = seat && seat.role === 'undercover'
      ? (game.wordPair.clues && game.wordPair.clues.undercover) || []
      : (game.wordPair.clues && game.wordPair.clues.civilian) || [];
    const prefixByPersona = {
      逻辑派: '从特征来看，',
      直球派: '说白了就是，',
      爱演戏: '听好了啊，我这个东西',
      谨慎派: '我觉得大概是，',
      反咬派: '先声明我可不是卧底，',
    };
    const prefix = prefixByPersona[view.mySeat.persona] || '';
    const candidatePool = [
      ...clueBank,
      ...GENERIC_FALLBACK_ANGLES,
    ];
    let pickedClue = '';
    for (const clue of candidatePool) {
      const candidateText = sanitizeSpeechText(`${prefix}${clue}。`);
      if (!containsSecretWordViolation(candidateText, myWord) && !detectDuplicateSpeech(game, candidateText).isDuplicate) {
        pickedClue = clue;
        break;
      }
    }
    if (!pickedClue) {
      pickedClue = `第${view.round}轮补充一个新角度，${view.mySeat.seatNumber}号觉得它在${game.wordPair.category || '日常'}场景里的辨识度很特别`;
    }
    const speech = sanitizeSpeechText(`${prefix}${pickedClue}。`);
    const thought = `（规则替补）拿到「${myWord}」，第 ${view.round} 轮给一个不重复的新线索，观察别人反应。`;
    return { speech, thought };
  }

  if (view.phase === GAME_PHASES.VOTING || view.phase === GAME_PHASES.PK_VOTING) {
    const targets = view.allowedActions.validVoteTargets;
    if (targets.length === 0) return null;
    const picked = targets[randomInt(targets.length)];
    return {
      targetSeatId: picked.seatId,
      thought: `（规则替补）结合第 ${view.round} 轮描述，觉得 ${picked.label} 的说法最有违和感，投他一票。`,
    };
  }
  return null;
}

function extractFirstJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function parseAgentTurnOutput(rawText, { phase, validTargetIds = [], seatWord = '', game = null } = {}) {
  const parsed = extractFirstJsonObject(rawText);
  if (phase === GAME_PHASES.SPEAKING || phase === GAME_PHASES.PK_SPEAKING) {
    let speech = '';
    let thought = '';
    if (parsed) {
      speech = sanitizeSpeechText(parsed.speech || parsed.text || parsed.message || '');
      thought = sanitizeThoughtText(parsed.thought || parsed.reasoning || '');
    } else {
      speech = sanitizeSpeechText(String(rawText || '').replace(/^["'「]+|["'」]+$/g, ''));
    }
    if (!speech) return { ok: false, code: 'EMPTY_SPEECH', reason: '模型未返回有效发言，请严格返回合法 JSON 且 speech 不能为空' };
    if (containsSecretWordViolation(speech, seatWord)) {
      return { ok: false, code: 'SECRET_WORD_LEAKED', reason: '发言中直接说出了秘密词，请换一种隐晦描述，绝对不能出现秘密词本身' };
    }
    if (game) {
      const dupCheck = detectDuplicateSpeech(game, speech);
      if (dupCheck.isDuplicate) {
        return {
          ok: false,
          code: 'DUPLICATE_SPEECH',
          reason: `发言与已有描述「${dupCheck.matchedSpeech ? dupCheck.matchedSpeech.text : ''}」高度重复，请换一个全新观察角度重新描述`,
        };
      }
    }
    return { ok: true, speech, thought };
  }

  if (phase === GAME_PHASES.VOTING || phase === GAME_PHASES.PK_VOTING) {
    const validSet = new Set(Array.isArray(validTargetIds) ? validTargetIds : []);
    let targetSeatId = '';
    let thought = '';
    if (parsed) {
      targetSeatId = sanitizeId(parsed.targetSeatId || parsed.target || parsed.vote || '');
      thought = sanitizeThoughtText(parsed.thought || parsed.reasoning || '');
    }
    if (!targetSeatId || !validSet.has(targetSeatId)) {
      // Try matching seat_N or "N号" in raw text as graceful fallback
      const raw = String(rawText || '');
      const seatMatch = raw.match(/seat_(\d)/i) || raw.match(/(\d)\s*号/);
      if (seatMatch) {
        const candidate = `seat_${seatMatch[1]}`;
        if (validSet.has(candidate)) targetSeatId = candidate;
      }
    }
    if (!targetSeatId || !validSet.has(targetSeatId)) {
      return { ok: false, code: 'INVALID_VOTE_TARGET', reason: `模型未返回合法投票目标，请从以下 seatId 中选择 1 个：${Array.from(validSet).join(', ')}` };
    }
    return { ok: true, targetSeatId, thought };
  }

  return { ok: false, code: 'UNKNOWN_PHASE', reason: '未知游戏阶段' };
}

module.exports = {
  GAME_TYPES,
  GAME_PHASES,
  GAME_PERSONAS,
  MODERATOR_VOICE,
  SEAT_VOICE_POOL,
  ALLOWED_AZURE_VOICES,
  pickSeatVoice,
  WORD_PAIRS,
  DEFAULT_MAX_ROUNDS,
  MIN_SEAT_COUNT,
  MAX_SEAT_COUNT,
  getDefaultUndercoverCount,
  normalizeUndercoverCount,
  formatAdapterTypeLabel,
  formatSeatDisplayName,
  formatSeatLabel,
  extractAgentModels,
  syncSeatEffectiveModel,
  pickWordPair,
  pickRandomLineup,
  createUndercoverGame,
  getAliveSeats,
  getRoundSpeakingOrder,
  getPkEligibleVoters,
  getValidVoteTargetsForSeat,
  getCurrentSpeakerSeat,
  getNextPendingVoterSeat,
  getNextActionableSeat,
  normalizeSpeechForDuplicateCheck,
  detectDuplicateSpeech,
  containsSecretWordViolation,
  submitSpeech,
  submitVote,
  resolveRoundVotes,
  resolvePkVotes,
  advanceFromReveal,
  submitSpectatorGuess,
  switchHumanToSpectate,
  takeOverSeatAsHuman,
  projectPlayerView,
  projectGameView,
  projectGameSummary,
  buildAgentTurnPrompt,
  generateRuleBotAction,
  parseAgentTurnOutput,
};
