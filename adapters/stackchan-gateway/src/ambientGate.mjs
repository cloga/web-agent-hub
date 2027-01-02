import { performance } from 'node:perf_hooks';
import { isExplicitWakeOrDirectCall } from './turnTrace.mjs';
import { joinContinuationTranscript } from './vad.mjs';

export const DEFAULT_AMBIENT_BUFFER_SIZE = 12;
export const DEFAULT_DEFER_WINDOW_MS = 3_500;
export const DEFAULT_FAR_FIELD_RMS_DB = -38;
export const DEFAULT_FAR_FIELD_MIN_SPEAKER_SCORE = 0.42;

const PUNCT_AND_SPACE_RE = /[\s\p{P}\p{S}]+/gu;

const DIRECT_ASSISTANT_INTENT_RE = /(?:帮我查|帮我算|帮我翻译|帮我写|帮我看看|查一下|搜一下|算一下|翻译一下|解释一下|是什么意思|怎么写|怎么做|为什么|天气怎么样|明天天气|今天天气|现在几点|几点了|闹钟|提醒我|日程|新闻|附近有什么|推荐一下)/u;

const FILLER_INTERJECTION_RE = /^(?:嗯+|哦+|噢+|啊+|诶+|哎+|呃+|唔+|呵+|哈+|嘿+|嘻+|喔+|好吧|行吧|好的呀|好的吧|对对对|对呀|对啊|是吧|是吗|真的吗|好家伙|哇+|哇塞|天哪|我的天|哎呀|我去|没事|没事儿|算了|随便|无所谓|行行行|好好好|明白|知道了|ok|okay|hmm+|uh+|ah+|oh+|yeah|yep|nope|haha+|lol|wow)$/iu;

const RESTAURANT_COMMERCE_RE = /(?:点菜|点单|加菜|上菜|催菜|买单|结账|扫码点餐|一键买单|打包带走|拿双筷子|加个菜|来一份|要一份|来碗|来杯|微辣|中辣|特辣|不要香菜|不要葱|少冰|去冰|正常糖|半糖|加饭|续杯|服务员|老板买单|老板结账|开发票|核销|团购券|代金券|优惠券|满减券|叠加.{0,4}券|美团券|抖音券|大众点评.{0,4}券|领券|用券|扫码付款|微信支付|支付宝付)/u;

const PHONE_CALL_RE = /(?:^喂[，,。！？!?\s]*(?:你好|在吗|听得到吗|能听见吗|哪位|谁呀|你到了吗|你到哪了)|^喂{1,3}[？?！!。]*$|听得到吗|听得清吗|能听见吗|信号不好|信号太差|我?先挂了|挂了啊|挂了哈|回头打给你|一会打给你|待会给你回电话|先这样吧.*挂|拜拜.*挂|我还在开车|我在开会.*一会打)/u;

const OTHER_ASSISTANT_WAKE_RE = /^(?:嘿|嗨|喂)?\s*(?:小度(?:小度)?|小爱(?:同学)?|天猫精灵|hey\s+siri|siri|小艺(?:小艺)?|小布(?:小布)?|hey\s+google|alexa)(?:$|[，,。！？!?\s])/iu;

const FAMILY_VOCATIVE_RE = /(?:^(?:老公|老婆|媳妇儿?|亲爱的|宝贝|宝宝|闺女|儿子|老爸|老妈|爸爸|妈妈|爸|妈|爷爷|奶奶|外公|外婆|哥哥|姐姐|弟弟|妹妹)[，,、\s]+|(?:老公|老婆|媳妇儿?|老爸|老妈)(?:[，,。！？!?\s]|$)|(?:爸爸|妈妈)(?:一直|现在|刚才|一会|马上)在)/u;
const FAMILY_DOMESTIC_RE = /(?:去接孩子|接娃|给娃|几点放学|回头跟.{1,8}(?:妈妈|爸爸|老师)聊聊|去拿快递|拿外卖|倒垃圾|洗碗|盛饭|多吃点|快点吃|慢点吃|别玩手机了|快去写作业|赶紧洗澡|睡觉去|递给我|拿一下纸巾|这个菜咸不咸|好吃吗|吃早餐了.*买|买杯奶茶)/u;
const ACTIVE_DOMESTIC_DIRECTIVE_RE = /(?:吃早餐了.*买|买杯奶茶|服务员.*(?:买单|结账|加菜)|老板(?:买单|结账))/u;

const INCOMPLETE_STARTER_RE = /^(?:那个|这个|就是说?|然后|但是|不过|如果|因为|所以|其实|对了|等等|等一下|我想问?|我要|你能|帮我|请问|你说|咱们|我们|还有|顺便|另外|那|这|就|可|但|咦|诶那个)$/u;
const ULTRA_SHORT_CJK_NOISE_RE = /^[\p{Script=Han}]{1,2}$/u;

/**
 * Pure <5ms local multi-signal negative gate for open-environment (`ambient`)
 * and strict-negative (`active`) speech.
 * Returns { action: 'PASS' | 'DROP' | 'DEFER', reason: string, category: string }.
 */
export function classifyAmbientUtterance(transcript, {
  listenState = 'ambient',
  rawRmsDb = null,
  speakerMatched = false,
  speakerScore = null,
  farFieldRmsDb = DEFAULT_FAR_FIELD_RMS_DB,
  farFieldMinSpeakerScore = DEFAULT_FAR_FIELD_MIN_SPEAKER_SCORE,
} = {}) {
  const raw = String(transcript || '').trim();
  if (!raw) return { action: 'DROP', reason: 'empty', category: 'empty' };
  if (isExplicitWakeOrDirectCall(raw)) {
    return { action: 'PASS', reason: 'explicit_wake', category: 'wake' };
  }

  const compact = raw.replace(PUNCT_AND_SPACE_RE, '');
  if (!compact) return { action: 'DROP', reason: 'empty', category: 'empty' };

  const isActive = listenState === 'active';
  const hasDirectAssistantIntent = DIRECT_ASSISTANT_INTENT_RE.test(raw);

  if (!isActive && compact.length <= 8 && FILLER_INTERJECTION_RE.test(compact)) {
    return { action: 'DROP', reason: 'filler_interjection', category: 'filler_interjection' };
  }

  if (!hasDirectAssistantIntent && OTHER_ASSISTANT_WAKE_RE.test(raw)) {
    return { action: 'DROP', reason: 'other_assistant_wake', category: 'other_assistant_wake' };
  }

  if (PHONE_CALL_RE.test(raw)) {
    return { action: 'DROP', reason: 'phone_call', category: 'phone_call' };
  }

  if (isActive) {
    if (!hasDirectAssistantIntent && (FAMILY_VOCATIVE_RE.test(raw) || ACTIVE_DOMESTIC_DIRECTIVE_RE.test(raw))) {
      return { action: 'DROP', reason: 'family_third_person', category: 'family_third_person' };
    }
    return { action: 'PASS', reason: 'active_window', category: 'active' };
  }

  if (!hasDirectAssistantIntent && RESTAURANT_COMMERCE_RE.test(raw)) {
    return { action: 'DROP', reason: 'restaurant_commerce', category: 'restaurant_commerce' };
  }

  if (!hasDirectAssistantIntent && (FAMILY_VOCATIVE_RE.test(raw) || FAMILY_DOMESTIC_RE.test(raw))) {
    return { action: 'DROP', reason: 'family_third_person', category: 'family_third_person' };
  }

  if (!hasDirectAssistantIntent) {
    const rmsNum = rawRmsDb !== null && rawRmsDb !== undefined && rawRmsDb !== '' ? Number(rawRmsDb) : NaN;
    const scoreNum = speakerScore !== null && speakerScore !== undefined && speakerScore !== '' ? Number(speakerScore) : NaN;
    if (Number.isFinite(rmsNum) && rmsNum <= farFieldRmsDb && !speakerMatched && Number.isFinite(scoreNum) && scoreNum < farFieldMinSpeakerScore) {
      return { action: 'DROP', reason: 'far_field_unmatched', category: 'far_field_unmatched' };
    }
  }

  if (compact.length <= 4 && INCOMPLETE_STARTER_RE.test(compact)) {
    return { action: 'DEFER', reason: 'short_incomplete_fragment', category: 'incomplete_fragment' };
  }

  if (!hasDirectAssistantIntent && ULTRA_SHORT_CJK_NOISE_RE.test(compact)
      && !(compact.length === 2 && (/[？?]$/.test(raw) || /^(?:你好|您好|在吗|早安|晚安|谢谢|多谢|再见|拜拜|救命|帮忙)$/u.test(compact)))) {
    return { action: 'DROP', reason: 'short_ambient_noise', category: 'short_ambient_noise' };
  }

  return { action: 'PASS', reason: 'ambient_pass', category: 'pass' };
}

// Unlike idle conversation, taking the floor requires an addressed action or a handoff.
const PLAYBACK_ACTION_RE = /^(?:帮我(?:查|算|翻译|写|看看|搜一下|找一下|打开|关闭|调|设|定|记|放|播|分析|总结|解释)|查一下|搜一下|算一下|翻译一下|解释一下|告诉我|跟我说|给我讲|提醒我|[设定]个?闹钟|你(?:能|可以|帮我|给我|知道|知不知道|说说|讲讲|查一下|查下|看看))/u;

export function isDirectedInterruption(text) {
  const request = text.trim().replace(/^(?:请你?|麻烦你?)\s*/u, '');
  if (FAMILY_VOCATIVE_RE.test(request) || FAMILY_DOMESTIC_RE.test(request) || PHONE_CALL_RE.test(request)
      || RESTAURANT_COMMERCE_RE.test(request) || OTHER_ASSISTANT_WAKE_RE.test(request)) return false;
  return PLAYBACK_ACTION_RE.test(request)
    || /^(?:(?:这是|换一?个)?新的?(?:一个)?(?:问题|话题|请求|指令|一句话[。！？!?]?$)|new (?:topic|request|question)\b)/iu.test(request);
}

/**
 * Per-device local ambient gate with DEFER fragment merging, bounded rolling
 * ambient context buffer, and drop/false-trigger telemetry counters.
 */
export function createAmbientGate({
  maxBufferPerDevice = DEFAULT_AMBIENT_BUFFER_SIZE,
  deferWindowMs = DEFAULT_DEFER_WINDOW_MS,
  nowImpl = Date.now,
} = {}) {
  const bufferCap = Math.max(1, Math.min(64, Math.floor(Number(maxBufferPerDevice) || DEFAULT_AMBIENT_BUFFER_SIZE)));
  const deferMs = Math.max(500, Math.min(15_000, Math.floor(Number(deferWindowMs) || DEFAULT_DEFER_WINDOW_MS)));
  const buffers = new Map();
  const pendingDefers = new Map();

  const stats = {
    evaluated: 0,
    passed: 0,
    dropped: 0,
    deferred: 0,
    deferredMerged: 0,
    deferredExpired: 0,
    agentSilentAfterPass: 0,
    quietLockTriggered: 0,
    byCategory: Object.create(null),
    lastLatencyMs: 0,
    maxLatencyMs: 0,
  };

  const devKey = (deviceId) => String(deviceId || 'default');

  function recordAmbientContext(deviceId, entry = {}) {
    const key = devKey(deviceId);
    const text = String(entry.transcript || '').trim().slice(0, 200);
    if (!text) return null;
    let list = buffers.get(key);
    if (!list) {
      list = [];
      buffers.set(key, list);
    }
    const item = {
      ts: entry.ts ? String(entry.ts) : new Date(nowImpl()).toISOString(),
      transcript: text,
      reason: String(entry.reason || '').slice(0, 60),
      category: String(entry.category || '').slice(0, 40),
      speaker: String(entry.speaker || '').slice(0, 60),
    };
    list.push(item);
    if (list.length > bufferCap) list.splice(0, list.length - bufferCap);
    return item;
  }

  function expirePendingDefer(deviceId, now) {
    const key = devKey(deviceId);
    const pending = pendingDefers.get(key);
    if (!pending) return null;
    if (now - pending.atMs > deferMs) {
      pendingDefers.delete(key);
      stats.deferredExpired += 1;
      recordAmbientContext(key, {
        transcript: pending.text,
        reason: 'ambient_deferred_expired',
        category: 'incomplete_fragment',
        speaker: pending.speaker,
        ts: new Date(pending.atMs).toISOString(),
      });
      return null;
    }
    return pending;
  }

  function clearPendingDefer(deviceId) {
    pendingDefers.delete(devKey(deviceId));
  }

  function finishLatency(t0) {
    const ms = Math.round((performance.now() - t0) * 1000) / 1000;
    stats.lastLatencyMs = ms;
    if (ms > stats.maxLatencyMs) stats.maxLatencyMs = ms;
    return ms;
  }

  function evaluate({
    deviceId = 'default',
    transcript = '',
    listenState = 'ambient',
    isWakeOrDirect = false,
    speaker = '',
    rawRmsDb = null,
    speakerMatched = false,
    speakerScore = null,
    nowMs = null,
  } = {}) {
    const t0 = performance.now();
    const now = (nowMs !== null && nowMs !== undefined && Number.isFinite(Number(nowMs))) ? Number(nowMs) : nowImpl();
    const key = devKey(deviceId);
    const raw = String(transcript || '').trim();
    stats.evaluated += 1;

    if (isWakeOrDirect || isExplicitWakeOrDirectCall(raw)) {
      clearPendingDefer(key);
      stats.passed += 1;
      return { action: 'PASS', reason: 'explicit_wake', category: 'wake', effectiveTranscript: raw, mergedPrefix: '', latencyMs: finishLatency(t0) };
    }

    if (listenState === 'active') {
      clearPendingDefer(key);
      const activeCls = classifyAmbientUtterance(raw, { listenState: 'active' });
      if (activeCls.action === 'DROP') {
        stats.dropped += 1;
        stats.byCategory[activeCls.category] = (stats.byCategory[activeCls.category] || 0) + 1;
        recordAmbientContext(key, {
          transcript: raw,
          reason: activeCls.reason,
          category: activeCls.category,
          speaker,
          ts: new Date(now).toISOString(),
        });
        return {
          action: 'DROP',
          reason: activeCls.reason,
          category: activeCls.category,
          effectiveTranscript: raw,
          mergedPrefix: '',
          latencyMs: finishLatency(t0),
        };
      }
      stats.passed += 1;
      return { action: 'PASS', reason: 'active_window', category: 'active', effectiveTranscript: raw, mergedPrefix: '', latencyMs: finishLatency(t0) };
    }

    const pending = expirePendingDefer(key, now);
    let candidate = raw;
    let mergedPrefix = '';
    if (pending && raw) {
      pendingDefers.delete(key);
      mergedPrefix = pending.text;
      candidate = joinContinuationTranscript(pending.text, raw);
      stats.deferredMerged += 1;
    }

    const cls = classifyAmbientUtterance(candidate, { listenState, rawRmsDb, speakerMatched, speakerScore });
    if (cls.action === 'DROP') {
      stats.dropped += 1;
      stats.byCategory[cls.category] = (stats.byCategory[cls.category] || 0) + 1;
      recordAmbientContext(key, {
        transcript: candidate,
        reason: cls.reason,
        category: cls.category,
        speaker,
        ts: new Date(now).toISOString(),
      });
      return {
        action: 'DROP',
        reason: cls.reason,
        category: cls.category,
        effectiveTranscript: candidate,
        mergedPrefix,
        latencyMs: finishLatency(t0),
      };
    }

    if (cls.action === 'DEFER' && !mergedPrefix) {
      stats.deferred += 1;
      stats.byCategory[cls.category] = (stats.byCategory[cls.category] || 0) + 1;
      pendingDefers.set(key, { text: raw, atMs: now, speaker: String(speaker || '') });
      return {
        action: 'DEFER',
        reason: cls.reason,
        category: cls.category,
        effectiveTranscript: raw,
        mergedPrefix: '',
        latencyMs: finishLatency(t0),
      };
    }

    stats.passed += 1;
    return {
      action: 'PASS',
      reason: mergedPrefix ? 'deferred_merged' : cls.reason,
      category: cls.category,
      effectiveTranscript: candidate,
      mergedPrefix,
      latencyMs: finishLatency(t0),
    };
  }

  function recordAgentSilent(deviceId, entry = {}) {
    stats.agentSilentAfterPass += 1;
    return recordAmbientContext(deviceId, {
      transcript: entry.transcript,
      reason: entry.reason || 'agent_silent_tag',
      category: 'agent_silent',
      speaker: entry.speaker || '',
      ts: entry.ts,
    });
  }

  function recordQuietLock() {
    stats.quietLockTriggered += 1;
  }

  function getAmbientContext(deviceId, limit = bufferCap) {
    const list = buffers.get(devKey(deviceId)) || [];
    const n = Math.max(0, Math.min(bufferCap, Math.floor(Number(limit) || bufferCap)));
    if (n === 0) return [];
    return list.slice(Math.max(0, list.length - n)).map((item) => ({ ...item }));
  }

  function clearDevice(deviceId) {
    const key = devKey(deviceId);
    buffers.delete(key);
    pendingDefers.delete(key);
  }

  function getSummary() {
    return {
      evaluated: stats.evaluated,
      passed: stats.passed,
      dropped: stats.dropped,
      deferred: stats.deferred,
      deferredMerged: stats.deferredMerged,
      deferredExpired: stats.deferredExpired,
      agentSilentAfterPass: stats.agentSilentAfterPass,
      quietLockTriggered: stats.quietLockTriggered,
      byCategory: { ...stats.byCategory },
      lastLatencyMs: stats.lastLatencyMs,
      maxLatencyMs: stats.maxLatencyMs,
      bufferedDevices: buffers.size,
    };
  }

  return {
    evaluate,
    preview: (context) => classifyAmbientUtterance(context.transcript, context),
    recordAmbientContext,
    recordAgentSilent,
    recordQuietLock,
    getAmbientContext,
    clearPendingDefer,
    clearDevice,
    getSummary,
    getTelemetry: getSummary,
  };
}
