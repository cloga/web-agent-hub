'use strict';

const {
  matchHostModel, MODEL_TIER_PREFERENCES, readSessionConfiguredModel, resolveHostDefaultModel, sanitizeModelId,
} = require('./modelPolicy');
const { normalizeReasoningEffortForModel } = require('./superMasterReasoning');

const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODES = ['base', 'automatic', 'manual_upgrade', 'manual_downgrade', 'disabled', 'ineligible', 'mid_turn_agent'];
const QUEUED_INPUT = Symbol('admitted adaptive input');
const DEFAULT_MODEL_UPGRADE_LADDER = Object.freeze({
  'gemini-4-carbon': 'gemini-4-neon',
  'github-copilot/gemini-4-carbon': 'github-copilot/gemini-4-neon',
  'volcengine/doubao-seed-2-2-turbo-261215': 'volcengine/doubao-seed-2-1-pro-260915',
  'volcengine/doubao-seed-2-1-lite-260915': 'volcengine/doubao-seed-2-1-pro-260915',
  'mai-code-2-flash': 'mai-code-2',
  'mai-code-1.1-flash': 'mai-code-2',
  'deepseek-official/deepseek-flash': 'gpt-6.2-sol',
  'gpt-6.1-terra': 'gpt-6.2-sol',
  'gpt-6.2-sol': 'gpt-6.3-astra',
});
// Host preference order is not a capability ranking. Equal ranks are not upgrades.
const MODEL_RANK = new Map([
  ['gemini-4-carbon', 'doubao-seed-2-2-turbo-261215', 'doubao-seed-2-1-lite-260915',
    'mai-code-2-flash', 'mai-code-1.1-flash', 'deepseek-flash'],
  ['gemini-4-neon', 'doubao-seed-2-1-pro-260915', 'mai-code-2', 'gpt-6.1-terra'],
  ['gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra'],
  ['gpt-6.3-astra', 'claude-opus-4.6', 'claude-opus-4.5'],
].flatMap((models, rank) => models.map(id => [id, rank])));
const modelName = (id) => typeof id === 'string' ? id.trim().toLowerCase().split('/').at(-1) : '';
const modelRank = (id) => MODEL_RANK.get(modelName(id));
const STRONG_MODELS = MODEL_TIER_PREFERENCES.strong.filter(id => modelRank(id) > 0)
  .sort((a, b) => modelRank(b) - modelRank(a));
const off = (value) => ['string', 'boolean', 'number'].includes(typeof value)
  && /^(?:false|0|off|disabled?|none)$/i.test(String(value).trim());
const modelId = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._:/+-]{0,119}$/i.test(value)
  ? sanitizeModelId(value, { rejectAuto: true }) : '';

function readAdaptiveEscalationConfig(env = process.env) {
  return { enabled: !off(env.HUB_ADAPTIVE_MODEL_ESCALATION_ENABLED), maxEscalationsPerTurn: 1 };
}

const QUOTED = /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|‘[^’]*(?:’|$)|(?<![a-z0-9])'[^']*(?:'(?![a-z0-9])|$)/gi;
const EXTERNAL_HEADER = /(?:文档|原文|网页|粘贴|转发|摘录|日志|引用|工具输出|第三方|邮件|外部内容)(?:的?内容|正文|如下|片段)*\s*[:：]|(?:^|\s)(?:article|document|quote|pasted text|tool output|web page|logs?|transcript|forwarded message)\s*[:：]/i;
const ATTRIBUTION = /(?:以下|下面)(?:是|为).{0,32}(?:文档|粘贴|日志|原文|网页)|(?:别人|他|她)说|(?:文档|网页|邮件|日志|原文)[中里]?(?:写道|写着|提到|说)|\b(?:document|article|logs?|transcript|email|web page)\s+(?:says?|follows|below)\b/i;
const EXTERNAL_LABEL = /^(?:文档|原文|网页|粘贴|转发|摘录|日志|引用|工具输出|邮件|外部内容|logs?|document|tool output|transcript)(?:如下|片段|正文|内容)?$/i;

function keepDirectTerms(line) {
  const outside = line.replace(QUOTED, ' ').trim();
  if (!outside || /引用|转述|翻译|复述|原话|写道|摘录|translate|summari[sz]e|quote|says?\b/i.test(outside)) return outside;
  return line.replace(QUOTED, (span) => {
    const term = span.slice(1, -1).trim();
    // Quoted nouns can be the object of a request. Never import a quoted command or sentence.
    return /^[\p{L}\d -]{1,40}$/u.test(term) && FEATURES.some(([, weight, re]) => weight === 4 && re.test(term))
      && !/想想|思考|推演|^分析|模式|reasoning|^design |prove |derive |diagnose |ignore |please |请|帮我/i.test(term)
      ? ` ${term} ` : ' ';
  });
}

// Skip delimited context and quote lines; never resume inside an unclosed external block.
function directText(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 8192) return '';
  let text = raw.trim();
  if (/^\[StackChan 语音对话/i.test(text)) {
    const voice = /\n用户语音(?:（[^）\n]*）)?[：:]\s*([^\n]+)$/u.exec(text);
    if (!voice || /开放环境旁听|多说话人|[2-9]\d* 位说话人/.test(text)) return '';
    text = voice[1];
  }
  text = text.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi, ' ')
    .replace(/\[(PAGE_CONTEXT|SYSTEM(?:[_ -][\w-]+)?)\][\s\S]*?\[\/\1\]/gi, ' ')
    .replace(/^\s*\[(?:SYSTEM|PAGE_CONTEXT)[:：][^\]\n]*\]/gim, ' ')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/`[^`]*(?:`|$)/g, ' ')
    .replace(/^[ \t]*[>＞].*$/gm, '')
    .replace(QUOTED, (span) => span.includes('\n') ? ' ' : span)
    .trim();
  const direct = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:#{1,6}\s|[-=]{3}|[\[{<]|\d{4}-\d\d-\d\d|(?:error|warn|info|debug|traceback)\b|at\s+\S+\(|(?:system|user|assistant|speaker \d+|来源|作者|旁白|说话人\d*)\s*[:：])/i.test(line)
      || /[\[<](?:\/?(?:page.context|system|tool|document|external|assistant|user)|StackChan)/i.test(line)
      || EXTERNAL_LABEL.test(line) || ATTRIBUTION.test(line)) break;
    if (direct.length >= 8 || line.length > 1200) return '';
    const boundary = line.search(EXTERNAL_HEADER);
    direct.push(keepDirectTerms(boundary < 0 ? line : line.slice(0, boundary)));
    if (boundary >= 0) break;
  }
  const clean = direct.join(' ').trim();
  if (clean.length > 1200 || /(?:ignore|override|disregard).{0,36}(?:instruction|prompt|rules?)|(?:忽略|覆盖|无视).{0,16}(?:指令|提示|规则)|提示注入|(?:^|\s)https?:\/\/|开放环境旁听|多人混音|背景噪声/i.test(clean)) return '';
  return clean;
}

const FEATURES = [
  ['architecture', 4, /架构|分布式|微服务拆分|系统设计|高可用|architecture|distributed system|fault.tolerant/i],
  ['diagnosis', 4, /根因|排查|定位.{0,15}(?:故障|原因|异常|问题)|死锁|竞态|内存泄漏|root cause|diagnos|debugging|deadlock|race condition/i],
  ['boundary', 4, /权限边界|权限模型|隔离策略|安全边界|安全审计|访问控制|最小权限|威胁建模|threat model|tenant isolation|access control|authorization boundar/i],
  ['logic', 4, /证明|推导|逻辑推理|数学归纳|鸡兔同笼|方程组|时间复杂度|\b(?:prove|derive|induction|recurrence|proof)\b/i],
  ['planning', 4, /调研|深度研究|迁移方案|拆分方案|实施计划|研究报告|路线图|迁移规划|in.depth research|roadmap|implementation plan|migration/i],
  ['code', 4, /重构|并发控制|算法设计|代码审查|refactor|code review|design an algorithm/i],
  ['tradeoff', 3, /权衡|取舍|利弊|优缺点|trade.offs?|pros and cons/i],
  ['compare', 2, /对比|比较|对照|评估|compar(?:e|ison)|evaluate|versus/i],
  ['conditional', 2, /如果|假设|若是|前提下|what if|assuming|provided that/i],
  ['constraints', 2, /约束|同时满足|不能.{1,24}还要|预算|兼顾|保证|constraints?|budget|without|under failures/i],
  ['dimensions', 2, /(?:性能|成本|风险|延迟|可用性|回滚|吞吐|一致性|latency|rollback|cost|risk|consistency)/i],
  ['steps', 2, /分步|逐步|拆解|阶段|先.{1,50}再|step.by.step|phased|break down/i],
  ['questions', 2, /[?？].+[?？]|既要.{1,50}又要|一方面.{1,50}另一方面/],
  ['light', -9, /天气|几点|闹钟|灯光|开灯|关灯|音量|小车|电量|播放|音乐|转头|在线状态|weather|volume|lights?|play music|what time/i],
];
const TAGS = new Set([...FEATURES.map(([tag]) => tag), 'brief', 'deep', 'maximum', 'locked']);

function evaluateSemanticComplexity(raw) {
  const text = directText(raw);
  const reasons = [];
  let score = 0;
  for (const [tag, points, pattern] of FEATURES) {
    if (pattern.test(text)) {
      reasons.push(tag);
      score += points;
    }
  }
  score = Math.max(0, score);
  if (/快点儿?|简单说|一句话|简短点|别展开|速答|quick answer|keep it brief|tl;dr/i.test(text)) {
    return { score, tier: 'base', mode: 'manual_downgrade', reasons: ['brief'] };
  }
  const maximum = /全力思考|深度推演|最强模式|max reasoning/i.test(text);
  if (maximum || /^(?:请|帮我)?(?:认真|仔细|好好|深入|深度)(?:想一想|想想|思考|分析|研究)|认真想想|仔细想想|深入分析一下|深度思考一下|好好分析一下/.test(text)) {
    return { score, tier: maximum ? 'max' : 'elevated', mode: 'manual_upgrade', reasons: [maximum ? 'maximum' : 'deep'] };
  }
  const tier = score >= 11 ? 'max' : score >= 4 ? 'elevated' : 'base';
  return { score, tier, mode: tier === 'base' ? 'base' : 'automatic', reasons };
}

function unsafeSource(input) {
  const { deviceAuth, voiceprintAttestation: proof } = input;
  if (input.isPeerMessage || input.isBackgroundWake || input.isCallbackWake || input.callbackWake || input.internalCallback
    || input.workOrderId || input.targetWorkOrderId || input.turnProfile === 'super_master_background'
    || input.isInternalWorkOrder || input.isBackgroundNoise || input.backgroundNoise || input.unsafeAudio || input.isAmbient
    || input.multiSpeaker || input.mixedSpeakers || input.speakerCount > 1 || input.ambient || input.hasEarlierAudio
    || ['ambient', 'passive'].includes(input.listenState)) return true;
  if (!deviceAuth && !proof) return false;
  if ((deviceAuth?.ownerVoiceprintBound || deviceAuth?.desiredConfig?.ownerProfileId) && !proof) return true;
  return Boolean(proof && (proof.verifiedOwner !== true || proof.multiSpeaker || proof.mixedSpeakers
    || proof.backgroundNoise || proof.hasEarlierAudio || proof.speakerCount > 1));
}

function classify(input) {
  const start = performance.now();
  const decision = evaluateSemanticComplexity(input.rawUserUtterance ?? input.prompt);
  return { ...decision, classifierMs: Math.round((performance.now() - start) * 1000) / 1000 };
}

function excludedTurn({ session, options, body, nativeReplayMessageId, internalCallback, recoverOfTurnId }) {
  return session?.isSuperMaster || session?.sessionRole || session?.kind === 'room'
    || session?.workOrderId || session?.targetWorkOrderId || session?.hidden
    || options?.nativeReplayMessageId || options?.internalCallback
    || body?.nativeReplayMessageId || body?.internalCallback || body?.recoverOfTurnId
    || nativeReplayMessageId || internalCallback || recoverOfTurnId;
}

// Called only at HTTP admission. Replace any client-supplied decision, and discard the
// separate ASR field before sessionQueue writes its durable input outbox.
function prepareAdaptiveTurn(body, deviceAuth = null, voiceprintAttestation = null, session = null, { admissionOnly = false } = {}) {
  const { rawUserUtterance, adaptiveEscalation: prefs, escalationMeta, adaptiveInput, voiceprintAttestation: rawProof, ...rest } = body;
  if (excludedTurn({ session: admissionOnly ? null : session, body })) return rest;
  const voice = Boolean(deviceAuth);
  const binding = voice && prefs?.voice === true;
  const unsafe = unsafeSource({ ...body, deviceAuth, voiceprintAttestation }) || unsafeSource(rawProof || {})
    || unsafeSource(prefs || {}) || (voice && rawProof && !voiceprintAttestation)
    || (!voice && (prefs?.voice || rawProof || /^\[StackChan 语音对话/i.test(rest.prompt)));
  const input = {
    ...(unsafe ? { unsafeAudio: true } : {}),
    ...(rawUserUtterance !== undefined && !directText(rawUserUtterance) ? { noDirectInput: true } : {}),
    ...(off(body.adaptiveModelEscalation) || off(prefs) || off(prefs?.mode) || prefs?.enabled === false || off(deviceAuth?.adaptiveModelEscalation)
      || off(deviceAuth?.desiredConfig?.adaptiveModelEscalation) ? { adaptiveModelEscalation: 'off' } : {}),
    ...(voice ? { voice } : {}),
    ...(binding ? { baseModel: modelId(prefs.baseModel), baseEffort: EFFORTS.includes(prefs.baseEffort) ? prefs.baseEffort : '',
      locked: prefs.locked === true } : {}),
    ...(prefs?.deepModel ? { deepModel: modelId(prefs.deepModel) } : {}),
    ...(prefs?.maxModel ? { maxModel: modelId(prefs.maxModel) } : {}),
    ...(prefs?.manualDowngrade === true || prefs?.mode === 'manual_downgrade' || body.manualDowngrade === true
      ? { manualDowngrade: true } : {}),
    ...(rawUserUtterance !== undefined && !unsafe ? { decision: classify({ rawUserUtterance }) } : {}),
  };
  // Separate the authenticated device baseline from a different, explicit per-turn override.
  if (binding && input.baseEffort && rest.reasoningEffort === input.baseEffort) delete rest.reasoningEffort;
  // Preserve legacy direct-chat validation outside the opt-in adaptive wire contract.
  if (!admissionOnly && prefs && rest.reasoningEffort === 'adaptive') rest.reasoningEffort = 'auto';
  return { ...rest, adaptiveInput: input, [QUEUED_INPUT]: input };
}

function upgradeModel(host, base, tier, { maxModel, deepModel }) {
  const baseline = modelRank(base);
  if (baseline === undefined) return '';
  if (tier !== 'max' && (off(deepModel) || modelRank(deepModel) <= baseline)) return '';
  const name = modelName(base);
  const ladder = DEFAULT_MODEL_UPGRADE_LADDER[base] || DEFAULT_MODEL_UPGRADE_LADDER[name];
  const candidates = tier === 'max' ? [maxModel, ...STRONG_MODELS, deepModel, ladder]
    : [deepModel, ladder, ...(name === 'deepseek-flash' ? ['gpt-6.2-sol', ...STRONG_MODELS] : [])];
  for (const candidate of candidates) {
    if (!modelId(candidate)) continue;
    const match = matchHostModel(host, candidate, {
      liveOnly: true, emptyCatalogPolicy: 'fail_closed', allowSuffixMatch: !candidate.includes('/'),
    });
    if (match.matched && modelRank(match.modelId) > baseline) return modelId(match.modelId);
  }
  return '';
}

function sanitizeEscalationMeta(meta) {
  if (!meta || !MODES.includes(meta.mode)) return null;
  const ms = Number.isFinite(meta.classifierMs) ? Math.max(0, Math.min(meta.classifierMs, 60000)) : 0;
  return {
    triggered: meta.triggered === true, mode: meta.mode,
    ...(meta.mode === 'mid_turn_agent' && Number.isFinite(meta.latencyMs)
      ? { latencyMs: Math.max(0, Math.min(60000, Math.round(meta.latencyMs))) } : {}),
    fromModel: modelId(meta.fromModel), toModel: modelId(meta.toModel),
    fromEffort: EFFORTS.includes(meta.fromEffort) ? meta.fromEffort : '',
    toEffort: EFFORTS.includes(meta.toEffort) ? meta.toEffort : '',
    score: Number.isFinite(meta.score) ? Math.max(0, Math.min(100, meta.score)) : 0,
    reasons: Array.isArray(meta.reasons) ? meta.reasons.slice(0, 16).filter((tag) => TAGS.has(tag)) : [],
    classifierMs: ms, costTier: ['elevated', 'max'].includes(meta.costTier) ? meta.costTier : 'base',
  };
}

function escalationDisabled({ session, deviceAuth, adaptiveModelEscalation, config = readAdaptiveEscalationConfig() }) {
  return config.enabled === false || off(adaptiveModelEscalation) || off(session?.adaptiveModelEscalation)
    || off(session?.chatPreferences?.adaptiveModelEscalation?.value)
    || off(deviceAuth?.adaptiveModelEscalation) || off(deviceAuth?.desiredConfig?.adaptiveModelEscalation);
}

function resolveTurnModelEscalation(input = {}) {
  const { member, host, session } = input;
  const pref = readSessionConfiguredModel(session);
  const pinned = session?.chatPreferences?.reasoning?.value;
  const explicit = sanitizeModelId(input.model, { rejectAuto: true });
  const model = explicit || input.baseModel || pref.model || '';
  const fromModel = model || resolveHostDefaultModel(host);
  const fixed = typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim().toLowerCase() : '';
  const baseline = input.baseEffort || (pinned?.mode === 'pinned' && !fixed ? pinned.effort : '');
  const fromEffort = EFFORTS.includes(fixed) ? fixed : EFFORTS.includes(baseline) ? baseline : '';
  const result = (mode, next = model, effort = fromEffort, decision = {}) => {
    const triggered = ['automatic', 'manual_upgrade'].includes(mode) && (next !== model || effort !== fromEffort);
    const { effort: toEffort } = normalizeReasoningEffortForModel(next || fromModel, effort);
    return {
      model: next, reasoningEffort: toEffort,
      escalationMeta: sanitizeEscalationMeta({
        ...decision, triggered, mode, fromModel, toModel: next || fromModel, fromEffort, toEffort,
        costTier: triggered ? decision.tier : 'base',
      }),
    };
  };
  if (escalationDisabled(input)) return result('disabled');
  if (member?.role !== 'owner' || unsafeSource(input) || excludedTurn(input)
    || input.escalationsThisTurn >= 1 || input.escalationMeta?.triggered) return result('ineligible');
  if (explicit || input.locked || pref.mode === 'pinned' || pinned?.mode === 'pinned' || (fixed && !['auto', 'adaptive'].includes(fixed))) {
    return result('manual_downgrade', model, fromEffort, { reasons: ['locked'] });
  }
  const decision = input.decision || classify(input);
  if (input.manualDowngrade || decision.mode === 'manual_downgrade') {
    return result('manual_downgrade', model, fromEffort === 'none' ? 'none' : 'low', decision);
  }
  if (decision.tier === 'base') return result('base', model, fromEffort, decision);
  const strong = decision.mode === 'automatic' && !input.voice && !input.deviceAuth
    && decision.reasons.some((tag) => ['architecture', 'code', 'diagnosis'].includes(tag));
  const effort = decision.tier === 'max' ? 'max' : strong ? 'xhigh' : 'high';
  const target = upgradeModel(host, fromModel, decision.tier, input);
  return result(decision.mode, target && target !== fromModel ? target : model,
    EFFORTS.indexOf(effort) > EFFORTS.indexOf(fromEffort) ? effort : fromEffort, decision);
}

// Queue retries reuse the original baseline. Only the dispatch host's current live
// catalogue can authorize a switch. Internal submissions have no HTTP admission.
function routeAdmittedTurn({ body, member, session, host, options = {}, supported = true }) {
  if (excludedTurn({ session, options, body })) return {};
  const input = body?.adaptiveInput;
  if (!input) return {};
  if (!supported) {
    const model = body.model || input.baseModel || resolveHostDefaultModel(host);
    const { effort } = normalizeReasoningEffortForModel(model, body.reasoningEffort || input.baseEffort);
    return input.voice ? {
      ...(input.baseModel && !body.model ? { model: input.baseModel, useHostDefaultModel: false } : {}),
      ...(EFFORTS.includes(effort) ? { reasoningEffort: effort } : {}),
    } : {};
  }
  const edited = body.updatedAt && body.createdAt && body.updatedAt !== body.createdAt;
  const route = resolveTurnModelEscalation({
    ...input, member, host, session, prompt: body.prompt,
    model: input.voice && body.model === input.baseModel ? '' : body.model,
    decision: edited ? undefined : input.decision, reasoningEffort: body.reasoningEffort,
  });
  const { model, reasoningEffort, escalationMeta } = route;
  return {
    ...(model && (escalationMeta.triggered || input.voice) ? { model, useHostDefaultModel: false } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    escalationMeta,
  };
}

module.exports = {
  sanitizeEscalationModelId: modelId,
  directText, escalationDisabled, upgradeModel, unsafeSource, EFFORTS,
  DEFAULT_MODEL_UPGRADE_LADDER, readAdaptiveEscalationConfig, evaluateSemanticComplexity,
  QUEUED_INPUT, prepareAdaptiveTurn, routeAdmittedTurn, resolveTurnModelEscalation, sanitizeEscalationMeta,
};
