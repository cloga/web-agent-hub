export const ALLOWED_SPEED_PRESETS = Object.freeze(['', 'fast', 'balanced', 'deep']);

export const SPEED_PRESETS = Object.freeze({
  fast: Object.freeze({
    id: 'fast',
    label: '快速模式',
    shortLabel: '快速',
    reasoningEffort: 'none',
    preferNoTools: true,
    promptHint: '请用极简自然口语直接回答，优先 1~2 句，不寒暄不展开长列表。',
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: '均衡模式',
    shortLabel: '均衡',
    reasoningEffort: 'none',
    preferNoTools: false,
    promptHint: '',
  }),
  deep: Object.freeze({
    id: 'deep',
    label: '深入思考模式',
    shortLabel: '深入思考',
    reasoningEffort: 'high',
    preferNoTools: false,
    promptHint: '请充分深入分析后再给出结论，最终口语播报保持条理清晰、先说核心结论。',
  }),
});

const CAMERA_VISION_INTENT_RE =
  /拍照|拍张|照张|看看.*(?:桌|前面|后面|画面|镜头|房间|家里|娃|作业|什么)|看下.*(?:桌|画面|镜头|什么)|摄像头|拍一下/u;

const DEVICE_CONTROL_INTENT_RE =
  /音量|静音|(?:大声|小声)(?:(?:一点|点)儿?|些|嘛|吧)|(?:响|轻)(?:一点|点)儿?|(?:声音|说话)(?:太小|太大|有点小|有点大|小了|大了|小啊|大啊|再大|再小|调大|调小|调高|调低|调轻|放大|放小|大一点|小一点|轻一点|轻点|响一点|响点)|(?:调大|调小|调高|调低|调轻|放大|放小|提高|降低|拉高|拉低|开大|开小).*(?:音量|声音)|音色|换(?:个|一个)?(?:男声|女声|声音)|(?:换|切)(?:成|到)?.*(?:语音|火山|azure|豆包)|抬头|低头|转头|扭头|回正|看着我|面向我|灯光|氛围灯|亮灯|关灯|呼吸灯|\bled\b|陪写作业|写作业模式|陪读模式|设备(?:状态|信息|诊断)|电量|固件/iu;

const GAMES_STAGE_INTENT_RE =
  /狼人杀|副屏|投屏|放张图|展示.*图片|打开网页/u;

const LIVE_TOOLS_INTENT_RE =
  /天气|气温|下雨|日程|日历|会议|提醒|闹钟|联网|上网|网页|网址|链接|新闻|热搜|热点|时事|局势|股价|股市|美股|a股|港股|行情|盘面|大盘|涨跌|汇率|金价|币价|比特币|基金|最新|实时|比分|赛程|航班|车次|火车票|高铁票|机票|快递|路况|(?:最近|近期|今年|本月|本周).*(?:数据|消息|新闻|进展|动态|新书|发布|上市|版本)|查(?:一下|一查|查|找|询|看)|搜(?:一下|一搜|搜|索)|帮我(?:看下|看一下|查|搜|找|调)|宿主机|节点|在线状态|诊断|日志|代码|文件|仓库|\bgit\b|\bgithub\b|\bpull\s*request\b|\bpr\b|\bissue\b|邮件|发消息|运行|执行|重启|升级|检查.*(?:状态|报错|失败|电脑)/iu;

const CHIEF_HANDOFF_INTENT_RE =
  /\bchief\b|总管|大总管|转交|派单|派给|提(?:个|一个)?需求|安排(?:一下|人|别|执行|处理|开发|修|改)|(?:帮我|给我|去|把).*(?:改(?:一?下|成|为|个|名|掉)|修(?:一?下|复|好|个)?|加(?:个|一个|上|入)|新增|添加|开发|实现|重构|优化|部署|发布|发版|合并|提交|同步)|(?:修|解决|排查).*\bbug\b|\bbug\b.*(?:修|改|查)|改(?:一?下)?(?:代码|配置|文案|界面|页面|按钮|提示词|名字|名称)|待你拍板/iu;

const DEEP_THINK_PREFIX_RE =
  /^(?:请|帮我)?(?:认真|仔细|好好|深入|深度)(?:想一想|想想|思考|分析|研究)/u;

const DEEP_THINK_INLINE_RE =
  /(?:认真想想|仔细想想|深入分析一下|深度思考一下|好好分析一下)/u;

export function normalizeSpeedPreset(raw) {
  if (typeof raw !== 'string') return '';
  const norm = raw.trim().toLowerCase();
  return ALLOWED_SPEED_PRESETS.includes(norm) ? norm : '';
}

export function hasToolIntent(transcript) {
  if (typeof transcript !== 'string') return false;
  const clean = transcript.trim();
  if (!clean) return false;
  return (
    CAMERA_VISION_INTENT_RE.test(clean)
    || DEVICE_CONTROL_INTENT_RE.test(clean)
    || GAMES_STAGE_INTENT_RE.test(clean)
    || LIVE_TOOLS_INTENT_RE.test(clean)
    || CHIEF_HANDOFF_INTENT_RE.test(clean)
  );
}

export function hasDeepThinkIntent(transcript) {
  if (typeof transcript !== 'string') return false;
  const clean = transcript.trim();
  if (!clean) return false;
  return DEEP_THINK_PREFIX_RE.test(clean) || DEEP_THINK_INLINE_RE.test(clean);
}

export const DEEP_MODEL_UPGRADE_MAP = Object.freeze({
  'deepseek-official/deepseek-flash': 'deepseek-official/deepseek-v4-pro',
  'volcengine/deepseek-v4-1-flash-261214': 'volcengine/deepseek-v4-pro-ga-260813',
  'volcengine/doubao-seed-2-2-turbo-261215': 'volcengine/doubao-seed-2-1-pro-260915',
  'volcengine/doubao-seed-2-1-lite-260915': 'volcengine/doubao-seed-2-1-pro-260915',
  'mai-code-2-flash': 'mai-code-2',
  'mai-code-1.1-flash': 'mai-code-2',
  'gemini-4-carbon': 'gemini-4-neon',
  'github-copilot/gemini-4-carbon': 'github-copilot/gemini-4-neon',
});

const DEEP_MODEL_OPT_OUT_RE = /^(?:off|none|false|disable|disabled)$/i;

export function resolveDeepModel(boundModel = '', explicitDeepModel = '') {
  const cleanBound = typeof boundModel === 'string' ? boundModel.trim() : '';
  const cleanExplicit = typeof explicitDeepModel === 'string' ? explicitDeepModel.trim() : '';
  if (DEEP_MODEL_OPT_OUT_RE.test(cleanExplicit)) {
    return { model: cleanBound, upgraded: false };
  }
  if (cleanExplicit) {
    return { model: cleanExplicit, upgraded: cleanExplicit !== cleanBound };
  }
  if (!cleanBound) {
    return { model: '', upgraded: false };
  }
  const mapped = DEEP_MODEL_UPGRADE_MAP[cleanBound.toLowerCase()] || '';
  if (mapped) {
    return { model: mapped, upgraded: mapped !== cleanBound };
  }
  return { model: cleanBound, upgraded: false };
}

export function resolveTurnExecutionOptions({ computeBinding = null, transcript = '', deepModel = '' } = {}) {
  const basePolicy = computeBinding?.toolPolicy === 'full_with_approval' ? 'hitl' : 'readonly';
  const presetId = normalizeSpeedPreset(computeBinding?.speedPreset);
  const deepEscalated = hasDeepThinkIntent(transcript);
  const boundEffort = typeof computeBinding?.reasoningEffort === 'string'
    ? computeBinding.reasoningEffort.trim()
    : '';
  const boundModel = typeof computeBinding?.model === 'string' ? computeBinding.model.trim() : '';
  const explicitDeep = (typeof computeBinding?.deepModel === 'string' && computeBinding.deepModel.trim())
    || (typeof deepModel === 'string' ? deepModel.trim() : '');
  let toolEscaped = false;
  let executionMode = basePolicy;
  let reasoningEffort = '';
  let effectivePreset = '';

  if (deepEscalated) {
    executionMode = basePolicy;
    reasoningEffort = 'high';
    effectivePreset = 'deep';
  } else if (presetId === 'fast') {
    toolEscaped = hasToolIntent(transcript);
    // Honor explicit full_with_approval permissions rather than stripping tools to no_tools;
    // keep no_tools + Tool-Intent Escape Valve for safe_readonly casual chit-chat.
    executionMode = basePolicy === 'hitl'
      ? basePolicy
      : (toolEscaped ? basePolicy : 'no_tools');
    reasoningEffort = boundEffort || 'none';
    effectivePreset = 'fast';
  } else if (presetId === 'balanced') {
    executionMode = basePolicy;
    reasoningEffort = boundEffort || 'none';
    effectivePreset = 'balanced';
  } else if (presetId === 'deep') {
    executionMode = basePolicy;
    reasoningEffort = boundEffort || 'high';
    effectivePreset = 'deep';
  } else {
    executionMode = basePolicy;
    reasoningEffort = boundEffort;
    effectivePreset = '';
  }

  const promptHint = effectivePreset && SPEED_PRESETS[effectivePreset]
    ? SPEED_PRESETS[effectivePreset].promptHint
    : '';
  const modelRouting = effectivePreset === 'deep'
    ? resolveDeepModel(boundModel, explicitDeep)
    : { model: boundModel, upgraded: false };

  return {
    executionMode,
    reasoningEffort,
    presetId,
    effectivePreset,
    toolEscaped,
    deepEscalated,
    promptHint,
    model: modelRouting.model,
    modelUpgraded: modelRouting.upgraded,
  };
}

export function resolveTelemetryPresetKey(rawOrBinding) {
  const raw = typeof rawOrBinding === 'string'
    ? rawOrBinding
    : (rawOrBinding?.effectivePreset || rawOrBinding?.speedPreset || '');
  return normalizeSpeedPreset(raw) || 'custom';
}

export function isLikelyBackgroundNoiseTranscript(transcript) {
  if (typeof transcript !== 'string') return true;
  const trimmed = transcript.trim();
  if (!trimmed) return true;
  const core = trimmed.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (!core) return true;
  // Drop isolated single Latin-letter ASR hallucinations (e.g. "I.", "a", "o", "e")
  // while preserving single-character CJK words ("好", "嗯", "救"), digits ("1"-"9"), and multi-letter words ("ok", "hi").
  if (/^[A-Za-z\uFF21-\uFF3A\uFF41-\uFF5A]$/.test(core)) return true;
  return false;
}
