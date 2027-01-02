import { normalizeSpeedPreset } from './speedPresets.mjs';
import { isContinuousListen } from './playbackBargeIn.mjs';
import { normalizeWakePrefix, STANDBY_BUBBLE, STANDBY_EXIT_RE } from './turnTrace.mjs';
import { parseMusicQueryVoiceCommand } from './neteaseMusic.mjs';
import { stopVoiceContent } from './musicOutputControl.mjs';
import { parseSmartHomeVoiceCommand, executeSmartHomeVoiceCommand } from './homeAssistant.mjs';
import { parsePhotoPoseVoiceCommand, executePhotoPoseCommand } from './photoPose.mjs';
import { parseStumpedVoiceCommand, executeStumpedCommand } from './stumpedReaction.mjs';
import { parseMiniGameVoiceCommand, executeMiniGameCommand } from './miniGames.mjs';
import { parseBirthdayVoiceCommand, executeBirthdayCommand } from './birthdayMode.mjs';
import { parsePlaceSceneryVoiceCommand, executePlaceSceneryCommand } from './placeScenery.mjs';
import { parseGameCompanionVoiceCommand, executeGameCompanionVoiceCommand } from './gameCompanion.mjs';
import {
  SMART_SPEAKER_CATALOG_ENTRIES,
  stripWakeWordPrefix,
  parseSmartSpeakerCommand,
  executeSmartSpeakerCommand,
} from './smartSpeakerCommands.mjs';

const LAYER1_MAX_CHARS = 16;
const MUSIC_STOP = /^(?:请|帮我)?(?:停止(?:播放|音乐|唱歌)|停播|(?:停掉|关[闭掉]?)音乐|把(?:音乐|歌)(?:停|关)掉?了?|(?:别|不要)再?(?:播放?|放|唱)了|stop\s+music)[呀啊吧吗]*$/iu;
const PLAYING_STOP = /^(?:(?:停下来|以前下来)[，,\s]*(?:不要|别)再?播了|先?停下|别放歌了?)[呀啊吧]*$/u;

const VOICE_PRESETS = Object.freeze({
  azure: Object.freeze([
    { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓', gender: 'female' },
    { id: 'zh-CN-YunxiNeural', label: '云希', gender: 'male' },
    { id: 'zh-CN-XiaoyiNeural', label: '晓伊', gender: 'female' },
    { id: 'zh-CN-YunjianNeural', label: '云健', gender: 'male' },
    { id: 'zh-CN-XiaochenNeural', label: '晓辰', gender: 'female' },
    { id: 'zh-CN-YunyangNeural', label: '云扬', gender: 'male' },
  ]),
  volcengine: Object.freeze([
    { id: 'multi_female_tuanzi_v3_uranus_bigtts', label: '团子 3.0', gender: 'female' },
    { id: 'multi_male_taocheng_v3_uranus_bigtts', label: '小天 3.0', gender: 'male' },
    { id: 'multi_female_wenrouxiaoya_v3_uranus_bigtts', label: '温柔小雅 3.0', gender: 'female' },
    { id: 'multi_male_yangguangqingnian_v3_uranus_bigtts', label: '阳光青年 3.0', gender: 'male' },
    { id: 'multi_female_wenroushunv_v3_uranus_bigtts', label: '温柔淑女 3.0', gender: 'female' },
    { id: 'multi_male_kailangdidi_v3_uranus_bigtts', label: '开朗弟弟 3.0', gender: 'male' },
    { id: 'multi_female_chunribu_v3_uranus_bigtts', label: '春日部姐姐 3.0', gender: 'female' },
    { id: 'multi_male_jamie_v3_uranus_bigtts', label: 'Jamie 3.0', gender: 'male' },
  ]),
});

export const VOICE_COMMAND_CATALOG = Object.freeze({
  layer1: Object.freeze([
    Object.freeze({ id: 'new_phase', title: '开启新阶段', examples: Object.freeze(['新开对话', '换个话题', '开启新阶段']) }),
    Object.freeze({ id: 'switch_session', title: '切换会话', examples: Object.freeze(['切到总管', '切回默认', '切换到会话…']) }),
    Object.freeze({ id: 'stop_speaking', title: '立即打断', examples: Object.freeze(['闭嘴', '停一下', '别说了']) }),
    Object.freeze({ id: 'listen_mode', title: '待机/旁听/对话切换', examples: Object.freeze(['进入待机', '保持安静', '你好小智', '退出待机', '先别插嘴', '旁听模式', '继续聊']) }),
    Object.freeze({ id: 'media', title: '播放与点歌', examples: Object.freeze(['放首歌', '放一首周杰伦的晴天', '播放稻香', '暂停', '继续播放', '下一首', '停止播放']) }),
    Object.freeze({ id: 'smart_home', title: '智能家居控制', examples: Object.freeze(['关电视', '打开客厅的电视', '打开风扇', '关闭空气净化器', '打开客厅灯', '关闭卧室空调', '拉开客厅窗帘']) }),
    Object.freeze({ id: 'switch_speech_provider', title: '切换语音引擎', examples: Object.freeze(['切换语音到火山', '切换语音到Azure', '切换语音到自动']) }),
    Object.freeze({ id: 'switch_voice', title: '切换音色', examples: Object.freeze(['换个音色', '换男声', '换女声']) }),
    Object.freeze({ id: 'set_volume', title: '调节音量', examples: Object.freeze(['大声点', '小声点', '音量调到50', '静音']) }),
    Object.freeze({ id: 'gaze', title: '头部朝向', examples: Object.freeze(['看我', '抬头一点', '低头一点', '回正']) }),
    Object.freeze({ id: 'voiceprint', title: '声纹管理', examples: Object.freeze(['记住我的声音，我是主人', '开启声纹过滤', '关闭声纹过滤', '清空声纹']) }),
    Object.freeze({ id: 'voice_help', title: '口令帮助', examples: Object.freeze(['你会哪些口令', '语音帮助', '怎么录声纹']) }),
    Object.freeze({ id: 'photo_pose', title: '拍照表情', examples: Object.freeze(['一起拍照', '摆个姿势', '茄子']) }),
    Object.freeze({ id: 'stumped', title: '脑筋急转弯', examples: Object.freeze(['考考你', '难住你了', '不考了']) }),
    Object.freeze({ id: 'mini_game', title: '喂食与小互动', examples: Object.freeze(['吃点东西', '喂你吃辣条', '喝点水', '打个盹', '变个魔术']) }),
    Object.freeze({ id: 'birthday', title: '生日蛋糕', examples: Object.freeze(['开启生日模式', '今天是妹妹的生日', '吹蜡烛']) }),
    Object.freeze({ id: 'place_scenery', title: '风景明信片', examples: Object.freeze(['我现在来到了北京', '带我去海边看风景', '我在哪里']) }),
    Object.freeze({ id: 'homework', title: '陪写作业模式', examples: Object.freeze(['开始写作业', '开始写作业20分钟', '休息一下', '写完了']) }),
    Object.freeze({ id: 'game_companion', title: '游戏陪玩模式', examples: Object.freeze(['我们来玩游戏', '我们来打游戏', '退出陪玩']) }),
    Object.freeze({ id: 'vision_watch', title: '定时视觉观察', examples: Object.freeze(['开始定时观察', '观察10分钟', '每10秒观察5分钟', '暂停观察', '继续观察', '停止观察', '汇报观察结果']) }),
    Object.freeze({ id: 'werewolf_control', title: '狼人杀模式', examples: Object.freeze(['玩狼人杀', '退出狼人杀']) }),
    ...SMART_SPEAKER_CATALOG_ENTRIES,
  ]),
  layer2: Object.freeze([
    Object.freeze({ id: 'agent_natural', title: '自然语言交给 Agent', examples: Object.freeze(['换个更聪明的模型', '看看我桌上是什么', '查天气 / 日程 / 副屏']) }),
  ]),
});

export function getVoiceCommandCatalog() {
  return {
    layer1: VOICE_COMMAND_CATALOG.layer1.map((c) => ({ id: c.id, title: c.title, examples: [...c.examples] })),
    layer2: VOICE_COMMAND_CATALOG.layer2.map((c) => ({ id: c.id, title: c.title, examples: [...c.examples] })),
  };
}

export function pickNextVoice(provider, currentVoice = '', preference = 'next') {
  const normProvider = provider === 'volcengine' ? 'volcengine' : 'azure';
  const pool = VOICE_PRESETS[normProvider] || VOICE_PRESETS.azure;
  const filtered = preference === 'male' || preference === 'female'
    ? pool.filter((v) => v.gender === preference)
    : pool;
  const list = filtered.length > 0 ? filtered : pool;
  const curIdx = list.findIndex((v) => v.id === currentVoice);
  const next = list[(curIdx + 1) % list.length];
  return { provider: normProvider, voice: next.id, label: next.label };
}

const ZH_DIGITS = Object.freeze({ 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 });

function parseVolumeNumber(raw) {
  const s = String(raw || '').trim().replace(/[%％分格]$/u, '');
  if (!s) return null;
  if (/^\d{1,3}$/.test(s)) {
    const n = Number(s);
    return n >= 0 && n <= 100 ? n : null;
  }
  if (s === '一百' || s === '满' || s === '最大') return 100;
  if (s === '最小') return 1;
  if (s === '一半') return 50;
  const m = s.match(/^([一二两三四五六七八九])?十([一二两三四五六七八九])?$/u);
  if (m) {
    const tens = m[1] ? ZH_DIGITS[m[1]] : 1;
    const ones = m[2] ? ZH_DIGITS[m[2]] : 0;
    return tens * 10 + ones;
  }
  return Object.prototype.hasOwnProperty.call(ZH_DIGITS, s) ? ZH_DIGITS[s] : null;
}

export function parseLayer1VoiceCommand(transcript, {
  sessionRouter = null,
  parseSpeechVoiceCommand = null,
  parseStageVoiceControl = null,
  homeworkActive = false, werewolfActive = false, gameCompanionActive = false, musicActive = false,
  pendingPowerOffActive = false, pendingBirthdayBlow = false,
  pendingRebootActive = false, pendingFoodChoice = null, pendingPlaceChoice = false,
} = {}) {
  if (typeof transcript !== 'string') return { matched: false };
  const cleaned = stripWakeWordPrefix(normalizeWakePrefix(transcript.trim()));
  if (!cleaned) return { matched: false };
  if (pendingPowerOffActive || pendingRebootActive) {
    const confirmCmd = parseSmartSpeakerCommand(cleaned, { homeworkActive, pendingPowerOffActive, pendingRebootActive });
    if (confirmCmd.matched) return confirmCmd;
  }
  const miniGame = parseMiniGameVoiceCommand(cleaned, pendingFoodChoice);
  if (miniGame.matched) return miniGame;
  const birthday = parseBirthdayVoiceCommand(cleaned, { pendingBirthdayBlow });
  if (birthday.matched) return birthday;
  for (const parse of [parsePhotoPoseVoiceCommand, parseStumpedVoiceCommand]) {
    const cmd = parse(cleaned);
    if (cmd.matched) return cmd;
  }
  if (cleaned.length <= LAYER1_MAX_CHARS) {
    if (/^(?:暂停|暂停播放|暂停播报|暂停音乐|停一下|先停一下)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'media', type: 'media', action: 'pause' };
    }
    if (/^(?:请|帮我)?(?:放首歌|放一首歌|来首歌|来一首歌|播放音乐|放音乐|听音乐|听首歌|听一首歌|play\s+music)[呀啊吧吗。！？!?.]*$/iu.test(cleaned)) {
      return { matched: true, command: 'music', type: 'music', action: 'play' };
    }
    if (MUSIC_STOP.test(cleaned) || (musicActive === true && PLAYING_STOP.test(cleaned))) {
      return { matched: true, command: 'music', type: 'music', action: 'stop' };
    }
    if (/^(?:上一首|上一曲)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'music', type: 'music', action: 'prev' };
    }
    if (/^(?:闭嘴|别说话了?|先别说话|不要说话|别出声|安静(?:点|一点|一下)?|先别说了|别讲话了?)[呀啊吧哦啦。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'listen_mode', type: 'listen_mode', action: 'quiet_lock' };
    }
    if (/^(?:先?别插嘴|不要插嘴|别搭话|别接话|旁听模式|进入旁听|开启旁听|只听不说|我们先吃饭|你先别插嘴)[呀啊吧哦啦。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'listen_mode', type: 'listen_mode', action: 'passive' };
    }
    if (STANDBY_EXIT_RE.test(cleaned) || /^(?:退出旁听|关闭旁听|继续聊|可以说话了|正常模式|恢复对话)[呀啊吧哦啦。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'listen_mode', type: 'listen_mode', action: 'active' };
    }
    if (/^(?:继续|继续播放|继续播报|接着播|接着说|恢复播放)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'media', type: 'media', action: 'resume' };
    }
    if (/^(?:跳过|下一位|下一个|下一首|切歌|再?换一?首歌?|跳过这段|换下一位)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'media', type: 'media', action: 'skip' };
    }
    if (/^(?:停下来|别说了|不要说了|停止播报|停止|stop|shut\s*up|(?:算了[，,\s]*)?(?:别|不用|不要)再?查了)$/iu.test(cleaned)) {
      return { matched: true, command: 'stop_speaking' };
    }
    if (/^(?:静音|音量归零|关掉声音|mute)$/iu.test(cleaned)) {
      return { matched: true, command: 'set_volume', volume: 0 };
    }
    if (/^(?:请|帮我)?(?:把)?(?:音量|声音)(?:(?:调大|调高|放大|加大|升高|提高|拉高|开大|加)(?:(?:一点|点)儿?|些)?|大(?:(?:一点|点)儿?|些))[呀啊吧哦啦]?$|^(?:大声(?:(?:(?:一点|点)儿?|些)[呀啊吧哦啦]?)?|声音大(?:(?:一点|点)儿?|些)[呀啊吧哦啦]?|volume\s*up)$/iu.test(cleaned)) {
      return { matched: true, command: 'set_volume', delta: 15 };
    }
    if (/^(?:请|帮我)?(?:把)?(?:音量|声音)(?:(?:调小|调低|调轻|放小|减小|降低|拉低|开小|减)(?:(?:一点|点)儿?|些)?|小(?:(?:一点|点)儿?|些))[呀啊吧哦啦]?$|^(?:小声(?:(?:(?:一点|点)儿?|些)[呀啊吧哦啦]?)?|轻(?:一点|点)儿?[呀啊吧哦啦]?|声音小(?:(?:一点|点)儿?|些)[呀啊吧哦啦]?|volume\s*down)$/iu.test(cleaned)) {
      return { matched: true, command: 'set_volume', delta: -15 };
    }
    const volMatch = cleaned.match(/^(?:请|帮我)?(?:把)?(?:音量|声音)(?:调到|设为|调成|调至|设置为|开到)?\s*([0-9一二两三四五六七八九十百零〇最大小满半]+[%％]?)$|^(?:set\s+)?volume\s+(?:to\s+)?(\d{1,3})%?$/iu);
    if (volMatch) {
      const parsedVol = parseVolumeNumber(volMatch[1] || volMatch[2]);
      if (parsedVol !== null) return { matched: true, command: 'set_volume', volume: parsedVol };
    }
    if (/^(?:请|帮我)?(?:新开(?:一个)?(?:对话|会话)|开启?新阶段|换个话题|重新开始|start\s+(?:new\s+)?(?:chat|phase))$/iu.test(cleaned)) {
      return { matched: true, command: 'new_phase' };
    }
    if (/^(?:请|帮我)?(?:换(?:一个|个)?男声|用男声|切(?:换)?(?:成|到)?男声|male\s+voice)$/iu.test(cleaned)) {
      return { matched: true, command: 'switch_voice', preference: 'male' };
    }
    if (/^(?:请|帮我)?(?:换(?:一个|个)?女声|用女声|切(?:换)?(?:成|到)?女声|female\s+voice)$/iu.test(cleaned)) {
      return { matched: true, command: 'switch_voice', preference: 'female' };
    }
    if (/^(?:请|帮我)?(?:换(?:一个|个)?(?:音色|声音)|下一个音色|切(?:换)?音色|next\s+voice)$/iu.test(cleaned)) {
      return { matched: true, command: 'switch_voice', preference: 'next' };
    }
    if (/^(?:请|帮我)?(?:退出|结束|停止|关闭|不玩|别玩|不想玩)\s*(?:狼人杀|游戏|播报|模式)(?:了)?[呀啊吧哦啦。！？!?.]*$/iu.test(cleaned)
      || (werewolfActive && /^(?:请|帮我)?(?:退出|不玩了|别玩了|不想玩了|结束吧|停了吧)[呀啊吧哦啦。！？!?.]*$/iu.test(cleaned))) {
      return { matched: true, command: 'werewolf_control', action: 'stop' };
    }
    if (/^(?:我们来)?(?:玩|开始|进入|打开)\s*狼人杀$/iu.test(cleaned)) {
      return { matched: true, command: 'werewolf_control', action: 'start' };
    }
    const companion = parseGameCompanionVoiceCommand(cleaned, { gameCompanionActive, werewolfActive });
    if (companion) return companion;
    const hwStartMatch = cleaned.match(/^(?:请|帮我)?(?:(?:陪我|开始|进入|打开)(?:写作业|做作业|陪读)(?:模式)?)\s*(?:([0-9一二两三四五六七八九十]{1,3})\s*分钟?)?$/u);
    if (hwStartMatch) {
      const parsedMins = hwStartMatch[1] ? parseVolumeNumber(hwStartMatch[1]) : null;
      const focusMinutes = parsedMins !== null && parsedMins >= 5 && parsedMins <= 60 ? parsedMins : undefined;
      return { matched: true, command: 'homework', type: 'homework', action: 'start', ...(focusMinutes ? { focusMinutes } : {}) };
    }
    if (/^(?:退出|结束|关闭)\s*(?:写作业|做作业|陪读)(?:模式)?$/u.test(cleaned) || (homeworkActive && /^(?:作业)?写完了[呀啊啦吧]*$/u.test(cleaned))) {
      return { matched: true, command: 'homework', type: 'homework', action: 'stop' };
    }
    if (homeworkActive && /^(?:休息一下|我要休息|休息一会儿|暂停写作业)[呀啊吧]*$/u.test(cleaned)) {
      return { matched: true, command: 'homework', type: 'homework', action: 'break' };
    }
    if (/^(?:进入待机|回到待机|待机模式|切到待机|待机|先休息|你先休息|去休息|休息吧|先?保持安静|(?:go\s+to\s+)?standby)[吧啦呀啊哦\p{P}\s]*$/iu.test(cleaned)) {
      return { matched: true, command: 'listen_mode', type: 'listen_mode', action: 'standby' };
    }
    if (homeworkActive && /^(?:继续写作业|回来写作业|开始下一轮)[呀啊吧]*$/u.test(cleaned)) {
      return { matched: true, command: 'homework', type: 'homework', action: 'resume' };
    }
    if (homeworkActive && /^(?:还有多久|作业进度|几颗星|几朵花)[呀啊吗呢]*$/u.test(cleaned)) {
      return { matched: true, command: 'homework', type: 'homework', action: 'status' };
    }
    if (/^(?:看我|看着我|看这边|面向我|转过来看我|找我|朝向我)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'gaze', type: 'gaze', action: 'track' };
    }
    if (/^(?:抬头|抬起头|抬头一点|看高一点|往上看一点)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'gaze', type: 'gaze', action: 'pitch_up' };
    }
    if (/^(?:低头|低下头|低头一点|看低一点|往下看一点)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'gaze', type: 'gaze', action: 'pitch_down' };
    }
    if (/^(?:回正|头回正|看前面|正视前方)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'gaze', type: 'gaze', action: 'reset' };
    }
    if (/^(?:清空声纹|忘记所有声纹|删除所有声纹)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'voiceprint', type: 'voiceprint', action: 'clear' };
    }
    if (/^(?:开启声纹过滤|只听熟人|只响应已注册声纹)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'voiceprint', type: 'voiceprint', action: 'gate', policy: 'enrolled_only' };
    }
    if (/^(?:关闭声纹过滤|听所有人|关闭熟人模式)[呀啊吧吗。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'voiceprint', type: 'voiceprint', action: 'gate', policy: 'tag' };
    }
    if (/^(?:怎么(?:录|录入|注册|用)声纹|声纹怎么用|声纹口令(?:有哪些)?)[呀啊吧吗呢。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'voice_help', type: 'voice_help', topic: 'voiceprint' };
    }
    if (/^(?:(?:你)?(?:会|支持|有)(?:哪些|什么)(?:语音)?口令|语音帮助|口令帮助|语音口令(?:清单)?)[呀啊吧吗呢。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'voice_help', type: 'voice_help', topic: 'all' };
    }
    if (/^(?:请|帮我)?(?:(?:切(?:换)?(?:到|成|为)?|开启?|进入|用|设为?)(?:快速|极速|快问快答|畅聊)(?:模式)?|(?:快速|极速|快问快答|畅聊)模式|快问快答|(?:回答|说话|响应)快(?:一点|点|些))$|^fast\s*mode$/iu.test(cleaned)) {
      return { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'fast' };
    }
    if (/^(?:请|帮我)?(?:(?:切(?:换)?(?:到|成|为)?|开启?|进入|用|设为?|恢复)(?:均衡|平衡|标准)(?:模式)?|(?:均衡|平衡|标准)模式)$|^balanced\s*mode$/iu.test(cleaned)) {
      return { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'balanced' };
    }
    if (/^(?:请|帮我)?(?:(?:切(?:换)?(?:到|成|为)?|开启?|进入|用|设为?)(?:深入思考|深度思考|深入|深度|认真思考)(?:模式)?|(?:深入思考|深度思考|深入|深度|认真思考)模式)$|^deep\s*(?:think(?:ing)?\s*)?mode$/iu.test(cleaned)) {
      return { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'deep' };
    }
    if (/^(?:(?:请|帮我)?(?:查看|查一下)?(?:现在|当前)(?:的)?(?:响应|速度|思考)?模式|(?:现在|当前)(?:是)?(?:什么|哪个|哪种)(?:响应|速度|思考)?模式)[呀啊吗呢。！？!?.]*$/u.test(cleaned)) {
      return { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'query' };
    }
    if (typeof parseStageVoiceControl === 'function') {
      const stageCmd = parseStageVoiceControl(cleaned);
      if (stageCmd?.matched) return { matched: true, command: 'stage_control', action: stageCmd.action };
    }
  }
  if (/^deep\s+thinking\s+mode$/i.test(cleaned)) {
    return { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'deep' };
  }

  const enrollMatch = cleaned.match(/^(?:记住我的声音|录入声纹|注册声纹)[，,、\s]*(?:我是|我叫|叫我)?([^\s，,。！？!?.]{1,16})[。！？!?.]*$/u);
  if (enrollMatch && enrollMatch[1]) {
    return { matched: true, command: 'voiceprint', type: 'voiceprint', action: 'enroll', name: enrollMatch[1].trim() };
  }

  const musicQueryCmd = parseMusicQueryVoiceCommand(cleaned);
  if (musicQueryCmd.matched) return musicQueryCmd;
  const smartHomeCmd = parseSmartHomeVoiceCommand(cleaned);
  if (smartHomeCmd.matched) return smartHomeCmd;

  const smartCmd = parseSmartSpeakerCommand(cleaned, { homeworkActive, pendingPowerOffActive: false });
  if (smartCmd.matched) return smartCmd;

  if (typeof parseSpeechVoiceCommand === 'function') {
    const speechCmd = parseSpeechVoiceCommand(cleaned);
    if (speechCmd?.matched) {
      return { matched: true, command: 'switch_speech_provider', provider: speechCmd.provider, label: speechCmd.label };
    }
  }

  if (typeof sessionRouter?.parseVoiceCommand === 'function') {
    const voiceCmd = sessionRouter.parseVoiceCommand(cleaned);
    if (voiceCmd?.matched) {
      return { matched: true, command: 'switch_session', target: voiceCmd.target };
    }
  }

  return parsePlaceSceneryVoiceCommand(cleaned, { pendingPlaceChoice });
}

export async function executeLayer1VoiceCommand(cmd, {
  device, signal, stage, werewolf, unbindWerewolf, homework, visionWatch, gameCompanion,
  musicOutput = null, homeAssistant = null, audioFocus, sessionRouter, hubClient,
  speakerGaze, speakerProfiles, speakerMatch, requestDeviceReboot,
  listenMode = null, ambientGate = null, hardwareCtrl, resumeAutoListening,
  timezone, now, sleepDelayMs, lastUplinkWav,
  getSpeechProvider, getSpeechVoice, setSpeechProvider,
  getSpeedPreset, setSpeedPreset,
  getVolume, setVolume,
  speakToDevice, buildEmotionMessage,
  setIdle, logger, autoBlowMs, celebrateHoldMs,
} = {}) {
  const toIdle = () => {
    if (typeof setIdle === 'function') setIdle();
    else device.conn.sendJson(buildEmotionMessage('neutral'));
  };
  switch (cmd.command || cmd.type) {
    case 'photo_pose': return executePhotoPoseCommand({ device, signal, speakToDevice, buildEmotionMessage, hardwareCtrl, stage, logger });
    case 'stumped': return executeStumpedCommand(cmd, { device, signal, speakToDevice, buildEmotionMessage, hardwareCtrl, stage, logger });
    case 'mini_game': return executeMiniGameCommand(cmd, { device, signal, speakToDevice, buildEmotionMessage, hardwareCtrl, stage, resumeAutoListening, logger });
    case 'birthday': return executeBirthdayCommand(cmd, { device, signal, speakToDevice, buildEmotionMessage, hardwareCtrl, stage, resumeAutoListening, logger, autoBlowMs, celebrateHoldMs });
    case 'place_scenery': return executePlaceSceneryCommand(cmd, { device, signal, speakToDevice, buildEmotionMessage, hardwareCtrl, stage, resumeAutoListening, setIdle: toIdle, logger });
    case 'game_companion': return executeGameCompanionVoiceCommand(cmd, { device, signal, speakToDevice, gameCompanion });
    case 'smart_home':
      return executeSmartHomeVoiceCommand(cmd, { homeAssistant, device, signal, speakToDevice });
    case 'vision_watch': {
      if (!visionWatch) return false;
      const { action, durationSec, intervalSec } = cmd;
      const result = action === 'start'
        ? await visionWatch.start({ durationSec, intervalSec }, device)
        : await visionWatch.control({ action });
      if (action === 'report' || !result.ok) {
        const reply = result.ok ? (result.report?.spokenSummary || '目前没有观察报告。')
          : result.error === 'game_companion_active' ? '请先退出陪玩，再开启视觉观察。' : '暂时无法执行观察指令，请确认机器人支持静默拍摄和观察提示。';
        await speakToDevice(device, reply, { emotion: 'neutral', signal });
      } else toIdle();
      return true;
    }
    case 'power':
    case 'screen':
    case 'local_time':
    case 'device_battery':
    case 'reminder':
    case 'repeat_last':
      return executeSmartSpeakerCommand(cmd, {
        device,
        signal,
        hardwareCtrl,
        speakerProfiles, speakerMatch, requestDeviceReboot,
        speakToDevice,
        resumeAutoListening,
        buildEmotionMessage,
        setIdle,
        timezone,
        now,
        sleepDelayMs,
        logger,
      });
    case 'media': {
      const owner = musicOutput?.getStatus().activeOutput;
      const content = audioFocus?.getState?.()?.content;
      const musicTransport = (owner === 'tv' || owner === 'stackchan') && (!content || content.owner === 'music');
      const commands = {
        pause: ['pause', 'pauseContent', '好的，已暂停。', '当前没有正在播放的内容。'],
        resume: ['resume', 'resumeContent', '好的，继续播放。', '当前没有可继续播放的内容。'],
        skip: ['next', 'skipContent', '好的，跳过当前内容。', '当前没有可跳过的内容。'],
      };
      if (!Object.hasOwn(commands, cmd.action)) return false;
      const [action, focusAction, success, unavailable] = commands[cmd.action];
      const res = musicTransport && action === 'pause' ? await stopVoiceContent(musicOutput, audioFocus, action, logger)
        : musicTransport ? await musicOutput.control({ action }) : audioFocus?.[focusAction]?.();
      await speakToDevice(device, res?.ok ? success : unavailable, { emotion: res?.ok && action !== 'pause' ? 'happy' : 'neutral', signal });
      return true;
    }
    case 'music': {
      if (cmd.action === 'stop') {
        const res = await stopVoiceContent(musicOutput, audioFocus, 'stop', logger);
        const msg = res?.music ? (res.ok ? '好的，已停止播放音乐。' : `暂时无法停止播放音乐：${res.error}`)
          : res?.ok ? '好的，已停止播放。' : '当前没有正在播放的音乐。';
        await speakToDevice(device, msg, { emotion: 'neutral', signal });
        return true;
      }
      if (!musicOutput) {
        await speakToDevice(device, '当前网关未启用本地音乐播放功能。', { emotion: 'neutral', signal });
        return true;
      }
      if (cmd.action === 'play') {
        const res = await musicOutput.control({ action: 'play', deviceId: device?.id || '', ...(cmd.query ? { query: cmd.query } : {}) });
        const msg = res?.ok
          ? (res.track?.name ? `好的，为你播放 ${res.track.name}。` : '好的，开始播放音乐。')
          : `暂时无法播放音乐：${res?.error || '未找到可播放文件'}`;
        await speakToDevice(device, msg, { emotion: res?.ok ? 'happy' : 'neutral', signal });
        return true;
      }
      if (cmd.action === 'prev') {
        const res = await musicOutput.control({ action: 'prev', deviceId: device?.id || '' });
        const msg = res?.ok
          ? (res.track?.name ? `好的，切换到上一首 ${res.track.name}。` : '好的，切换到上一首。')
          : '当前没有可切换的上一首音乐。';
        await speakToDevice(device, msg, { emotion: res?.ok ? 'happy' : 'neutral', signal });
        return true;
      }
      return false;
    }
    case 'stop_speaking':
      await stopVoiceContent(musicOutput, audioFocus, 'pause', logger);
      if (!signal?.aborted) toIdle();
      return true;
    case 'set_volume': {
      const current = typeof getVolume === 'function' ? getVolume() : 70;
      if (cmd.volume === undefined && cmd.delta < 0 && current === 0) { toIdle(); return true; }
      const target = cmd.volume ?? Math.max(1, Math.min(100, current + (cmd.delta || 0)));
      if (cmd.volume === undefined && target === current) {
        await speakToDevice(device, `音量已是 ${current}%`, { emotion: 'neutral', signal });
        return true;
      }
      const res = typeof setVolume === 'function' ? setVolume(target) : { ok: false, error: 'Volume control unsupported.' };
      if (!res.ok) {
        await speakToDevice(device, `调节音量失败：${res.error}`, { emotion: 'sad', signal });
        return true;
      }
      if (res.volume === 0) {
        toIdle();
      } else {
        await speakToDevice(device, `音量已调到 ${res.volume}%`, { emotion: 'happy', signal });
      }
      return true;
    }
    case 'stage_control': {
      stage.control({ action: cmd.action });
      const reply = cmd.action === 'camera_on'
        ? '好的，已打开副屏摄像头画面。'
        : (cmd.action === 'camera_off' ? '好的，已关闭摄像头画面。' : '好的，已执行副屏操作。');
      await speakToDevice(device, reply, { emotion: 'happy', signal });
      return true;
    }
    case 'switch_speech_provider': {
      const switched = setSpeechProvider(cmd.provider);
      const confirm = switched.ok ? `已切换语音提供方为 ${cmd.label}` : `切换语音失败：${switched.error}`;
      await speakToDevice(device, confirm, { emotion: switched.ok ? 'happy' : 'sad', signal });
      return true;
    }
    case 'switch_voice': {
      const currentProvider = typeof getSpeechProvider === 'function' ? getSpeechProvider() : 'auto';
      const currentVoice = typeof getSpeechVoice === 'function' ? getSpeechVoice() : '';
      const picked = pickNextVoice(currentProvider, currentVoice, cmd.preference);
      const targetProvider = currentProvider === 'auto' ? 'auto' : picked.provider;
      const switched = setSpeechProvider(targetProvider, { voice: picked.voice });
      const confirm = switched.ok ? `已切换音色为${picked.label}` : `切换音色失败：${switched.error}`;
      await speakToDevice(device, confirm, { emotion: switched.ok ? 'happy' : 'sad', signal });
      return true;
    }
    case 'switch_session': {
      const bound = sessionRouter.bindSession(cmd.target, { reason: 'voice' });
      const confirm = bound.ok ? `已切换到会话 ${bound.alias || bound.sessionId}` : `切换会话失败：${bound.error}`;
      await speakToDevice(device, confirm, { emotion: bound.ok ? 'happy' : 'sad', signal });
      return true;
    }
    case 'new_phase': {
      const activeId = sessionRouter.getActiveSession()?.sessionId || '';
      const cb = typeof sessionRouter.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null;
      if (activeId && typeof hubClient?.rolloverSession === 'function') {
        try {
          const rolled = await hubClient.rolloverSession(activeId, { reason: 'voice_new_phase' });
          if (rolled?.sessionId) {
            sessionRouter.bindSession(rolled.sessionId, { alias: 'stackchan', reason: 'voice_rollover' });
            await speakToDevice(device, `已开启新阶段，现在可以聊新话题了。`, { emotion: 'happy', signal });
            return true;
          }
        } catch (err) {
          if (err?.code === 'DIRECT_PHASE_ARCHIVED' && err?.data?.nextSessionId) {
            sessionRouter.bindSession(err.data.nextSessionId, { alias: 'stackchan', reason: 'voice_rollover' });
            await speakToDevice(device, '已切换到最新阶段。', { emotion: 'happy', signal });
            return true;
          }
        }
      }
      if (cb?.hostId && typeof hubClient?.createSession === 'function') {
        try {
          const created = await hubClient.createSession({ hostId: cb.hostId, title: 'StackChan' });
          if (created?.sessionId) {
            sessionRouter.bindSession(created.sessionId, { alias: 'stackchan', reason: 'voice_new_session' });
            await speakToDevice(device, '已开启新对话，请说吧。', { emotion: 'happy', signal });
            return true;
          }
        } catch { /* fall through */ }
      }
      await speakToDevice(device, '请先在网页端绑定算力节点后再开启新阶段。', { emotion: 'neutral', signal });
      return true;
    }
    case 'listen_mode': {
      if (cmd.action === 'quiet_lock') {
        await stopVoiceContent(musicOutput, audioFocus, 'pause', logger);
        if (signal?.aborted) return true;
        hardwareCtrl?.stopPulse?.(device);
        if (typeof listenMode?.enterQuietLock === 'function') listenMode.enterQuietLock(device?.id, 'quiet_lock');
        else listenMode?.enterPassive?.(device?.id, 'quiet_lock', { quietUntilWake: true });
        ambientGate?.recordQuietLock?.(device?.id);
        const quietBubble = '已静音旁听 · 叫小智唤醒';
        if (isContinuousListen(device?.mode) && device?.conn?.readyState === 'open' && typeof resumeAutoListening === 'function') {
          resumeAutoListening(device, { feedbackState: 'passive' });
        } else if (typeof hardwareCtrl?.setFeedbackState === 'function') {
          hardwareCtrl.setFeedbackState(device, 'passive');
        } else {
          toIdle();
        }
        hardwareCtrl?.showScreenBubble?.(device, quietBubble);
        stage?.updateSubtitle?.({ author: 'StackChan (旁听)', text: quietBubble, emotion: 'neutral', session: sessionRouter?.getActiveSession?.() });
        return true;
      }
      if (cmd.action === 'standby' || cmd.action === 'passive') {
        const standby = cmd.action === 'standby';
        if (standby) {
          if (typeof listenMode?.enterStandby === 'function') listenMode.enterStandby(device?.id, 'voice_standby');
          else listenMode?.enterPassive?.(device?.id, 'voice_standby', { quietUntilWake: true });
        } else {
          listenMode?.enterPassive?.(device?.id, 'voice_command');
        }
        await speakToDevice(device, standby ? '好的，我先进入待机，有事叫你好小智就行。' : '好，我先旁听不插嘴，叫我再聊。', {
          emotion: 'happy', signal, postState: 'passive',
        });
        if (signal?.aborted) return true;
        if (isContinuousListen(device?.mode) && device?.conn?.readyState === 'open' && typeof resumeAutoListening === 'function') {
          resumeAutoListening(device, { feedbackState: 'passive' });
        } else {
          hardwareCtrl?.setFeedbackState?.(device, 'passive');
        }
        if (standby) {
          hardwareCtrl?.showScreenBubble?.(device, STANDBY_BUBBLE);
          stage?.updateSubtitle?.({ author: 'StackChan (待机)', text: STANDBY_BUBBLE, emotion: 'neutral', session: sessionRouter?.getActiveSession?.() });
        }
        return true;
      }
      if (cmd.action === 'active') {
        listenMode?.enterActive?.(device?.id, 'voice_command');
        await speakToDevice(device, '好嘞，我回来了，你说吧。', { emotion: 'happy', signal });
        return true;
      }
      return false;
    }
    case 'gaze': {
      if (!speakerGaze) {
        await speakToDevice(device, '当前暂不支持头部朝向调节。', { emotion: 'neutral', signal });
        return true;
      }
      if (cmd.action === 'track') {
        const res = await speakerGaze.trackSpeakerVisually(device, { force: true });
        if (!res?.found) speakerGaze.applyStatePosture?.(device, 'speaking', { force: true });
        await speakToDevice(device, res?.found ? '看到你啦。' : '好，我面向你啦。', { emotion: 'happy', signal });
        return true;
      }
      if (cmd.action === 'pitch_up') {
        speakerGaze.nudgeTarget(device.id, { deltaPitch: 8 });
        await speakToDevice(device, '好，抬头一点了。', { emotion: 'happy', signal });
        return true;
      }
      if (cmd.action === 'pitch_down') {
        speakerGaze.nudgeTarget(device.id, { deltaPitch: -8 });
        await speakToDevice(device, '好，低头一点了。', { emotion: 'happy', signal });
        return true;
      }
      if (cmd.action === 'reset') {
        speakerGaze.resetTarget(device.id);
        await speakToDevice(device, '好，已经回正了。', { emotion: 'happy', signal });
        return true;
      }
      return false;
    }
    case 'voiceprint': {
      if (!speakerProfiles) {
        await speakToDevice(device, '当前暂不支持声纹功能。', { emotion: 'neutral', signal });
        return true;
      }
      if (cmd.action === 'enroll') {
        if (!lastUplinkWav || lastUplinkWav.length === 0) {
          await speakToDevice(device, '刚才的音频太短，请靠近麦克风再说一遍。', { emotion: 'neutral', signal });
          return true;
        }
        const res = await speakerProfiles.enroll(cmd.name, lastUplinkWav);
        if (res?.ok) {
          await speakToDevice(device, `已记住${res.profile?.name || cmd.name}的声音啦。`, { emotion: 'happy', signal });
        } else {
          await speakToDevice(device, '刚才的音频太短或不够清晰，请靠近麦克风再说一遍。', { emotion: 'neutral', signal });
        }
        return true;
      }
      if (cmd.action === 'clear') {
        speakerProfiles.clearProfiles();
        await speakToDevice(device, '已清空本地声纹库。', { emotion: 'happy', signal });
        return true;
      }
      if (cmd.action === 'gate') {
        const res = speakerProfiles.setGatePolicy(cmd.policy);
        const ok = res?.ok !== false;
        const confirm = ok
          ? (cmd.policy === 'enrolled_only' ? '已开启声纹过滤，只响应已注册的熟人声音。' : '已关闭声纹过滤，恢复响应所有人声音。')
          : `设置声纹过滤失败：${res?.error || '未知错误'}`;
        await speakToDevice(device, confirm, { emotion: ok ? 'happy' : 'sad', signal });
        return true;
      }
      return false;
    }
    case 'speed_preset': {
      if (cmd.action === 'query') {
        const cur = typeof getSpeedPreset === 'function'
          ? getSpeedPreset()
          : (sessionRouter?.getComputeBinding?.()?.speedPreset || '');
        const norm = normalizeSpeedPreset(cur);
        const queryReplies = {
          fast: '当前是快速模式。',
          balanced: '当前是均衡模式。',
          deep: '当前是深入思考模式。',
        };
        await speakToDevice(device, queryReplies[norm] || '当前未指定预置模式，走默认配置。', { emotion: 'neutral', signal });
        return true;
      }
      const applyPreset = typeof setSpeedPreset === 'function'
        ? setSpeedPreset
        : (typeof sessionRouter?.setSpeedPreset === 'function' ? (p) => sessionRouter.setSpeedPreset(p) : null);
      const res = applyPreset ? applyPreset(cmd.preset) : { ok: false, error: '当前暂不支持切换响应模式。' };
      if (!res?.ok) {
        await speakToDevice(device, `切换响应模式失败：${res?.error || '未知错误'}`, { emotion: 'sad', signal });
        return true;
      }
      const confirmReplies = {
        fast: '已切换到快速模式，闲聊会更快。',
        balanced: '已切换到均衡模式。',
        deep: '已切换到深入思考模式，适合复杂问题。',
      };
      await speakToDevice(device, confirmReplies[res.speedPreset] || '已更新响应模式。', { emotion: 'happy', signal });
      return true;
    }
    case 'voice_help': {
      const text = cmd.topic === 'voiceprint'
        ? '对我说「记住我的声音，我是你的名字」就能录入声纹；还可以说「开启声纹过滤」只听熟人，「关闭声纹过滤」或「清空声纹」。'
        : '本地快口令：说「进入待机」保持收音，说「你好小智」或「退出待机」恢复对话；设备休眠说「退下、休眠、晚安、息屏」，关机说「彻底关机」；重启设备说「重启机器人」，再说「确认重启」或「取消」，需登记家人声纹。生活说「5分钟后提醒我、现在几点、还剩多少电、亮一点、深色模式、再说一遍」；点歌说「放一首周杰伦的晴天、暂停、下一首」；控家电说「关电视、打开风扇、打开客厅灯、关闭空调」；声纹说「记住我的声音」；需要多想想直接说「认真想想…」；控制说「大声点、换个音色、看我、回正、新开对话、玩狼人杀」；摆拍说「一起拍照、茄子」；小游戏说「吃点东西」后说食物名或点屏幕，也可说「吃面包、喝点水、打个盹、变个魔术」。说「开启生日模式」或「今天是妹妹的生日」，许愿后说「吹」或点屏幕吹蜡烛。';
      await speakToDevice(device, text, { emotion: 'happy', signal });
      return true;
    }
    case 'homework': {
      if (!homework) {
        await speakToDevice(device, '当前网关未启用陪写作业模式。', { emotion: 'neutral', signal });
        return true;
      }
      if (cmd.action === 'start') {
        if (gameCompanion?.isActive()) { await speakToDevice(device, '请先退出陪玩，再开启陪写作业。', { signal }); return true; }
        if (homework.isActive()) {
          await speakToDevice(device, '已经在陪写作业模式里啦，继续加油哦。', { emotion: 'happy', signal });
          return true;
        }
        await speakToDevice(device, '开始写作业啦，坐直看我一下，三秒标定坐姿哦。', { emotion: 'happy', signal });
        const res = await homework.startHomework({ speakPrompt: false, ...(cmd.focusMinutes ? { focusMinutes: cmd.focusMinutes } : {}) });
        if (!res?.ok && !res?.aborted) await speakToDevice(device, `开启陪写作业失败：${res?.error || '未知错误'}`, { emotion: 'sad', signal });
        return true;
      }
      if (cmd.action === 'break') {
        await homework.controlHomework({ action: 'break', speakAnnouncement: false });
        await speakToDevice(device, '好呀，先休息放松一下吧！', { emotion: 'happy', signal });
        return true;
      }
      if (cmd.action === 'resume') {
        await homework.controlHomework({ action: 'resume', speakAnnouncement: false });
        await speakToDevice(device, '好，我们继续专注写作业吧！', { emotion: 'happy', signal });
        return true;
      }
      if (cmd.action === 'stop') {
        await homework.stopHomework({ speakGoodbye: false });
        await speakToDevice(device, '辛苦啦！今天真棒，已经把小结发给爸爸妈妈了。', { emotion: 'happy', signal });
        return true;
      }
      if (cmd.action === 'status') {
        const st = homework.getState();
        const mins = Math.max(1, Math.ceil((st.remainingMs || 0) / 60_000));
        const msg = st.phase === 'break'
          ? `休息还剩约 ${mins} 分钟，已获得 ${st.stars || 0} 朵小红花。`
          : `本轮专注还剩约 ${mins} 分钟，已获得 ${st.stars || 0} 朵小红花，继续加油哦。`;
        await speakToDevice(device, msg, { emotion: 'happy', signal });
        return true;
      }
      return false;
    }
    case 'werewolf_control': {
      if (cmd.action === 'stop') {
        if (werewolf?.isActive?.()) {
          unbindWerewolf?.();
          await speakToDevice(device, '已退出狼人杀模式。', { emotion: 'neutral', signal });
        } else {
          await speakToDevice(device, '当前没有进行中的狼人杀对局。', { emotion: 'neutral', signal });
        }
        return true;
      }
      if (werewolf?.isActive?.()) {
        await speakToDevice(device, '已经在狼人杀对局中了，轮到你时直接发言就行。', { emotion: 'happy', signal });
        return true;
      }
      // When not in a Werewolf game, pass through to the Agent so it can call werewolf_start_game.
      return false;
    }
    default:
      return false;
  }
}

export async function dispatchTurnWithPhaseFollow({
  sessionId,
  followPhase = true,
  keyframes = [],
  turnOpts,
  hubClient,
  sessionRouter,
  device,
  signal,
}) {
  const runOnce = async (sid) => {
    if (signal?.aborted) return null;
    device.activeTurnSessionId = sid;
    const attachments = [];
    for (let i = 0; i < keyframes.length; i += 1) {
      if (signal?.aborted) return null;
      attachments.push(await hubClient.uploadAttachment(sid, {
        buffer: keyframes[i].data,
        filename: `stackchan-keyframe-${keyframes[i].ts}-${i + 1}.jpg`,
        mime: 'image/jpeg',
      }));
    }
    if (signal?.aborted) return null;
    const { turnId, raw } = await hubClient.sendTurn(sid, { ...turnOpts, attachments });
    const escalationMeta = raw?.message?.escalationMeta || raw?.escalationMeta;
    return { sessionId: sid, turnId, ...(escalationMeta ? { escalationMeta } : {}) };
  };
  try {
    return await runOnce(sessionId);
  } catch (err) {
    if (followPhase && !signal?.aborted && err?.code === 'DIRECT_PHASE_ARCHIVED' && err?.data?.nextSessionId) {
      const nextId = String(err.data.nextSessionId).trim();
      sessionRouter.bindSession(nextId, { alias: 'stackchan', reason: 'phase_follow' });
      return runOnce(nextId);
    }
    throw err;
  }
}

function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export async function maybeAutoRolloverAfterTurn({
  sessionId,
  rolloverRecommendation,
  sessionRouter,
  hubClient,
  logger = console,
  signal = null,
  busyRetryDelayMs = 1200,
} = {}) {
  if (!rolloverRecommendation?.recommended || !sessionId || typeof hubClient?.rolloverSession !== 'function') {
    return { rolled: false };
  }
  if (signal?.aborted) {
    return { rolled: false, reason: 'aborted' };
  }
  const active = typeof sessionRouter?.getActiveSession === 'function' ? sessionRouter.getActiveSession() : null;
  const isManagedSession = Boolean(
    active
    && active.sessionId === sessionId
    && (active.alias === 'stackchan' || active.computeBindingSessionId === sessionId),
  );
  if (!isManagedSession) {
    return { rolled: false, reason: 'not_auto_session' };
  }
  const reason = `auto_${String(rolloverRecommendation.reason || 'direct_phase').slice(0, 40)}`;
  const checkStillOwner = () => {
    if (signal?.aborted) return 'aborted';
    const latest = typeof sessionRouter?.getActiveSession === 'function' ? sessionRouter.getActiveSession() : null;
    if (!latest || latest.sessionId !== sessionId) return 'session_changed';
    return '';
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const staleBefore = checkStillOwner();
    if (staleBefore) return { rolled: false, reason: staleBefore };
    try {
      const res = await hubClient.rolloverSession(sessionId, { reason, ...(signal ? { signal } : {}) });
      const staleAfter = checkStillOwner();
      if (staleAfter) return { rolled: false, reason: staleAfter };
      if (res?.sessionId) {
        sessionRouter.bindSession(res.sessionId, { alias: 'stackchan', reason: 'auto_direct_phase' });
        logger?.info?.(`[stackchan-gateway] auto directPhase rollover succeeded: ${sessionId} -> ${res.sessionId} (${reason})`);
        return { rolled: true, sessionId: res.sessionId, reason };
      }
      return { rolled: false };
    } catch (err) {
      const staleErr = checkStillOwner();
      if (staleErr) return { rolled: false, reason: staleErr };
      if (err?.code === 'DIRECT_PHASE_ARCHIVED' && err?.data?.nextSessionId) {
        const nextId = String(err.data.nextSessionId).trim();
        sessionRouter.bindSession(nextId, { alias: 'stackchan', reason: 'auto_direct_phase' });
        return { rolled: true, sessionId: nextId, reason: 'phase_follow' };
      }
      if (err?.code === 'DIRECT_SESSION_BUSY' && attempt === 0) {
        await sleepAbortable(Math.max(0, Number(busyRetryDelayMs) || 0), signal);
        const staleRetry = checkStillOwner();
        if (staleRetry) return { rolled: false, reason: staleRetry };
        continue;
      }
      logger?.warn?.(`[stackchan-gateway] auto directPhase rollover skipped: ${err?.message || err}`);
      return { rolled: false };
    }
  }
  return { rolled: false };
}
