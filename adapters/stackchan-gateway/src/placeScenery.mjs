import { cancelPhotoPose, executeEmotionPerformance } from './photoPose.mjs';
import { isContinuousListen } from './playbackBargeIn.mjs';

// Match landmarks before their cities: 上海迪士尼 is a fairground, not a skyline.
const THEMES = [
  ['place_amusement', /迪士尼|迪斯尼|游乐场|游乐园|欢乐谷|环球影城|环球度假区|方特|长隆|主题乐园|摩天轮|水上乐园|乐高乐园/u, '摩天轮转起来啦'],
  ['place_space', /太空|宇宙|星空|月球|月亮|火星|地球|木星|土星|金星|水星|海王星|银河系?|空间站|外星球/u, '星星眨眼啦'],
  ['place_desert', /沙漠|沙丘|戈壁|撒哈拉|敦煌|鸣沙山|月牙泉|塔克拉玛干|埃及|金字塔|迪拜/u, '沙丘像布丁'],
  ['place_snow', /雪山|雪地|雪乡|雪景|冰雪|冰川|滑雪|北极|南极|哈尔滨|长白山|珠穆朗玛|珠峰|富士山|阿尔卑斯/u, '雪人来啦'],
  ['place_paris', /巴黎|法国|埃菲尔|艾菲尔|卢浮宫|塞纳河|凯旋门|Paris/iu, '铁塔闪闪亮'],
  ['place_beach', /海边|海滩|沙滩|大海|海岛|海滨|海岸|海洋|海南|三亚|厦门|鼓浪屿|青岛|大连|秦皇岛|北戴河|威海|舟山|普吉岛|巴厘岛|马尔代夫|夏威夷|黄金海岸/u, '浪花来挠脚丫啦'],
  ['place_mountain', /山顶|山里|山峰|高山|山上|山区|山谷|山林|森林|黄山|泰山|华山|峨眉山|张家界|九寨沟|桂林|阳朔|西藏|拉萨|香格里拉|草原|瀑布|(?:山|岭|峰|峡谷)$/u, '云朵戴在山顶上'],
  ['place_beijing', /北京|天安门|故宫|长城|八达岭|颐和园|天坛|鸟巢|Beijing/iu, '红墙金瓦真漂亮'],
  ['place_shanghai', /上海|外滩|东方明珠|陆家嘴|黄浦江|Shanghai/iu, '高楼亮灯啦'],
];
const SCENIC_ENDINGS = THEMES.map(([, pattern]) => new RegExp(`(?:${pattern.source})$`, pattern.flags));
const TOWNS = /^(?:天津|重庆|广州|深圳|杭州|南京|成都|武汉|西安|郑州|长沙|合肥|济南|沈阳|长春|石家庄|太原|福州|南昌|南宁|海口|昆明|贵阳|兰州|西宁|银川|呼和浩特|乌鲁木齐|香港|澳门|台北|台湾|云南|新疆|内蒙古|四川|苏州|无锡|宁波|珠海|丽江|大理|乌镇|西湖|中国|日本|美国|英国|东京|伦敦|纽约|新加坡|悉尼|罗马|威尼斯|老家)$/u;
const PLACE_ENDING = /(?:省|市|县|区|镇|村|乡|城|都|国|州|岛|港|湾|湖|河|江|海|溪|谷|泉|桥|塔|宫|寺|园|景点|广场|基地|博物馆|世界|仙境|小路|大街|学校|山|峰|岭|星球|星上|月球上|冰雪大世界)$/u;
const WEATHER_OR_TIME = /天气|气温|温度|几度|下雨|下雪|刮风|晴天|阴天|预报|冷不冷|热不热|几点|时间|星期|几号|今天|明天|闹钟|提醒/u;
const OTHER_INTENT = /打开|关闭|关掉|开灯|关灯|空调|窗帘|电视|音量|播放|音乐|怎么|什么|为啥|多少|哪|谁|有没有|是不是|能不能|吗|介绍|讲讲|告诉|帮我|查询|推荐|历史|攻略|作业|学习|吃饭|睡觉|上班|上课|玩游戏|开会|聊天|等你|想你|^(?:在|我|你|请|看|想|听|读|玩|去|等|找|喜欢|可以|现在)/u;
const INDOORS = /客厅|卧室|厨房|餐厅|书房|浴室|洗手间|卫生间|房间|屋里|办公室|教室|床上|沙发|家里|^(?:家|家中|室内|门口|小区|公司|这里|那里|这儿|那儿)$/u;

export function resolvePlaceScenery(placeName) {
  return THEMES.find(([, pattern]) => pattern.test(placeName))?.[0] ?? 'place_town';
}

export function parsePlaceSceneryVoiceCommand(cleaned, { pendingPlaceChoice = false } = {}) {
  if (typeof cleaned !== 'string') return { matched: false };
  const text = cleaned.replace(/\s+/gu, '').replace(/[。！？!?.，,]+$/u, '');
  if (!text || text.length > 18) return { matched: false };
  const phrase = text.replace(/[呀啊吧哦啦呢嘛哇喽]+$/u, '');
  const result = (action) => ({ matched: true, command: 'place_scenery', type: 'place_scenery', action });
  if (pendingPlaceChoice && /^(?:取消|不看了|算了)$/u.test(phrase)) return result('cancel');
  if (/^(?:(?:我现在|现在我|我)(?:来到了?|到了|在))哪[里儿]?$/u.test(phrase)) return result('ask');

  const arrival = phrase.match(/^(我现在来到了|现在我来到了|我来到了?|我到了|我在|带我去)(.+)$/u);
  const view = phrase.match(/^看看(.+)的风景$/u);
  if (!arrival && !view && !pendingPlaceChoice) return { matched: false };
  const explicitView = Boolean(view || arrival?.[2].endsWith('看风景'));
  const placeName = (view?.[1] ?? arrival?.[2] ?? phrase).replace(/(?:看风景|了)$/u, '');
  if (!/^[\p{Script=Han}A-Za-z]{1,16}$/u.test(placeName) || WEATHER_OR_TIME.test(placeName) || OTHER_INTENT.test(placeName)
      || (!explicitView && INDOORS.test(placeName))) return { matched: false };
  // A location statement or bare follow-up needs positive place evidence;
  // explicit travel requests can also name an invented destination.
  if (!explicitView && (!arrival || arrival[1] === '我在') && !TOWNS.test(placeName)
      && !PLACE_ENDING.test(placeName) && !SCENIC_ENDINGS.some((pattern) => pattern.test(placeName))) return { matched: false };
  return { ...result('show'), placeName, emotion: resolvePlaceScenery(placeName) };
}

const pendingByDevice = new Map();
const CHOICE_MS = 20_000;

export function getPendingPlaceChoice(device) {
  const pending = pendingByDevice.get(device?.id);
  return Boolean(pending && pending.device === device && device.conn?.readyState === 'open' && Date.now() < pending.expiresAt);
}

export function clearPendingPlaceChoice(device) {
  const pending = pendingByDevice.get(device?.id);
  if (pending && pending.device === device) pending.clear();
}

function waitForPlace(device, signal) {
  pendingByDevice.get(device.id)?.clear();
  function clear() {
    if (pendingByDevice.get(device.id)?.clear !== clear) return;
    pendingByDevice.delete(device.id);
    clearTimeout(timer);
    signal?.removeEventListener('abort', clear);
  }
  const timer = setTimeout(clear, CHOICE_MS);
  timer.unref?.();
  pendingByDevice.set(device.id, { device, clear, expiresAt: Date.now() + CHOICE_MS });
  signal?.addEventListener('abort', clear, { once: true });
}

export async function executePlaceSceneryCommand(cmd, options) {
  const { device, signal, speakToDevice, stage, holdMs = 7000 } = options;
  if (signal?.aborted || device?.conn?.readyState !== 'open') return true;
  clearPendingPlaceChoice(device);
  if (cmd.action === 'cancel') {
    if (isContinuousListen(device.mode)) options.resumeAutoListening?.(device);
    if (!device.listening) options.setIdle?.();
    return true;
  }
  if (cmd.action === 'ask') {
    cancelPhotoPose(device, { clearEmotion: true });
    const text = '小探险家，给我个地名吧！';
    waitForPlace(device, signal);
    stage?.updateSubtitle?.({ author: 'StackChan', text, emotion: 'happy' });
    await speakToDevice(device, text, { emotion: 'happy', signal });
    return true;
  }
  const { placeName, emotion } = cmd;
  const caption = THEMES.find(([id]) => id === emotion)?.[2] ?? '送你一座童话小镇';
  return executeEmotionPerformance({
    ...options, holdMs, spokenLine: `${placeName}，${caption}！`,
    pose: { emotion, bubble: '风景明信片', label: '风景明信片', fallbackEmotion: 'happy', requiresCapability: true, clearOnAbort: true },
  });
}
