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

const GAMES_STAGE_INTENT_RE =
  /狼人杀|副屏|投屏|放张图|展示.*图片|打开网页/u;

const LIVE_TOOLS_INTENT_RE =
  /天气|气温|下雨|日程|日历|会议|提醒|闹钟|查一下|帮我查|查一查|搜一下|搜索|查查|宿主机|节点|在线状态|诊断|日志|代码|文件|仓库|\bgit\b|\bgithub\b|\bpull\s*request\b|\bpr\b|\bissue\b|邮件|发消息|运行|执行|重启|升级|检查.*(?:状态|报错|失败|电脑)/iu;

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
    || GAMES_STAGE_INTENT_RE.test(clean)
    || LIVE_TOOLS_INTENT_RE.test(clean)
  );
}

export function hasDeepThinkIntent(transcript) {
  if (typeof transcript !== 'string') return false;
  const clean = transcript.trim();
  if (!clean) return false;
  return DEEP_THINK_PREFIX_RE.test(clean) || DEEP_THINK_INLINE_RE.test(clean);
}

export function resolveTurnExecutionOptions({ computeBinding = null, transcript = '' } = {}) {
  const basePolicy = computeBinding?.toolPolicy === 'full_with_approval' ? 'hitl' : 'readonly';
  const presetId = normalizeSpeedPreset(computeBinding?.speedPreset);
  const deepEscalated = hasDeepThinkIntent(transcript);
  const boundEffort = typeof computeBinding?.reasoningEffort === 'string'
    ? computeBinding.reasoningEffort.trim()
    : '';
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
    executionMode = toolEscaped ? basePolicy : 'no_tools';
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

  return {
    executionMode,
    reasoningEffort,
    presetId,
    effectivePreset,
    toolEscaped,
    deepEscalated,
    promptHint,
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
