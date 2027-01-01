export const DETAIL_HINT = '详细内容请在网页端查看。';
export const DEFAULT_SPOKEN_MAX_CHARS = 320;
export const DEFAULT_SPOKEN_MAX_SENTENCES = 5;

function stripMarkdownNoise(markdown) {
  let hadCodeBlocks = false;
  let text = String(markdown || '').replace(/\r\n?/g, '\n');

  // Remove fenced code blocks (closed and unclosed trailing)
  text = text.replace(/```[\s\S]*?```/g, () => {
    hadCodeBlocks = true;
    return '\n';
  });
  text = text.replace(/```[\s\S]*$/g, () => {
    hadCodeBlocks = true;
    return '\n';
  });

  // Remove markdown table separator lines and convert pipe delimiters to spaces
  text = text.replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm, '\n');
  text = text.replace(/[ \t]*\|[ \t]*/g, ' ');

  // Preserve readable link/image labels while dropping URLs
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');

  // Remove raw HTTP(S) URLs
  text = text.replace(/https?:\/\/[^\s<>()]+/gi, '');

  // Remove long Windows and POSIX file paths
  text = text.replace(/[A-Za-z]:\\(?:[^\s"'`<>|]+\\)+[^\s"'`<>|]*/g, '');
  text = text.replace(/(^|[\s(])(?:\/[a-zA-Z0-9._-]+){3,}\/?/g, '$1');

  // Collapse inline code backticks; keep short readable tokens, omit noisy long ones
  text = text.replace(/`([^`\n]+)`/g, (_, inner) => {
    const token = inner.trim();
    if (!token || token.length > 40 || /https?:\/\//i.test(token) || /[\\/]/.test(token)) {
      return '';
    }
    return token;
  });

  // Strip internal opaque IDs (sessions, work orders, decisions, approvals, host actions, follow-ups, turns, messages)
  text = text.replace(/(?<![a-z0-9_])s_[0-9a-f]{8,}(?![a-z0-9_])/gi, '');
  text = text.replace(/(?<![a-z0-9_])(?:wo|dec|apr|hac|fu|t|m)_[a-z0-9_]{6,}(?![a-z0-9_])/gi, '');

  // Strip standalone 7-40 char hex git SHAs (require at least one digit and one a-f letter)
  text = text.replace(/(?<![a-z0-9_])(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![a-z0-9_])/gi, '');

  // Remove empty parentheses/brackets left behind after stripping IDs/URLs/SHAs
  text = text.replace(/[（(\[]\s*[）)\]]/g, '');

  // Strip horizontal rules, headings, blockquotes, and list markers
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '\n');
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  text = text.replace(/^[ \t]{0,3}>[ \t]?/gm, '');
  text = text.replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, '');

  // Strip emphasis markers without breaking snake_case identifiers
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/(^|[\s(\[「（])\*([^*\n]+)\*(?=[\s)\]」）。，,!?！？;；:]|$)/gu, '$1$2');
  text = text.replace(/(^|[\s(\[「（])_([^_\n]+)_(?=[\s)\]」）。，,!?！？;；:]|$)/gu, '$1$2');
  text = text.replace(/[*~]/g, '');

  // Normalize horizontal whitespace while keeping newlines as sentence breaks
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');

  return { text, hadCodeBlocks };
}

function splitSentences(text) {
  if (!text) return [];
  const rawParts = [];
  const lines = text.split('\n');

  for (const line of lines) {
    let start = 0;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      const isZhOrEnd = ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?';
      const isEnPeriod = ch === '.' && (i === line.length - 1 || /\s/.test(line[i + 1]));
      if (isZhOrEnd || isEnPeriod) {
        const chunk = line.slice(start, i + 1).trim();
        if (chunk) rawParts.push(chunk);
        start = i + 1;
      }
    }
    const rest = line.slice(start).trim();
    if (rest) rawParts.push(rest);
  }

  return rawParts.filter((s) => /[\p{L}\p{N}]/u.test(s));
}

export function extractSpokenSentences(markdown, { maxChars = DEFAULT_SPOKEN_MAX_CHARS, maxSentences = DEFAULT_SPOKEN_MAX_SENTENCES } = {}) {
  const { text: cleaned, hadCodeBlocks } = stripMarkdownNoise(markdown);
  const allSentences = splitSentences(cleaned);

  if (allSentences.length === 0) {
    if (hadCodeBlocks) {
      const hint = DETAIL_HINT.slice(0, Math.max(0, maxChars));
      return {
        text: hint,
        sentences: hint ? [hint] : [],
        truncated: false,
        hadCodeBlocks: true,
      };
    }
    return { text: '', sentences: [], truncated: false, hadCodeBlocks: false };
  }

  const limitSentences = Math.max(1, Number.isFinite(maxSentences) ? Math.floor(maxSentences) : DEFAULT_SPOKEN_MAX_SENTENCES);
  const limitChars = Math.max(1, Number.isFinite(maxChars) ? Math.floor(maxChars) : DEFAULT_SPOKEN_MAX_CHARS);

  let truncated = false;
  const selected = [];
  let charCount = 0;

  for (let i = 0; i < allSentences.length; i += 1) {
    if (selected.length >= limitSentences) {
      truncated = true;
      break;
    }
    const sentence = allSentences[i];
    const sepLen = selected.length > 0 ? 1 : 0;
    const willNeedHint = hadCodeBlocks || i < allSentences.length - 1;
    const hintReserve = willNeedHint && limitChars > DETAIL_HINT.length + 4 ? DETAIL_HINT.length + 1 : 0;

    if (charCount + sepLen + sentence.length <= limitChars - hintReserve) {
      selected.push(sentence);
      charCount += sepLen + sentence.length;
    } else if (selected.length === 0) {
      const budget = Math.max(1, limitChars - hintReserve - 1);
      selected.push(`${sentence.slice(0, budget).trimEnd()}…`);
      truncated = true;
      break;
    } else {
      truncated = true;
      break;
    }
  }

  if ((truncated || hadCodeBlocks) && !selected[selected.length - 1]?.includes(DETAIL_HINT)) {
    const joinedLen = selected.join(' ').length;
    if (joinedLen + 1 + DETAIL_HINT.length <= limitChars) {
      selected.push(DETAIL_HINT);
    } else if (limitChars >= DETAIL_HINT.length) {
      const available = Math.max(0, limitChars - DETAIL_HINT.length - 2);
      if (available > 0 && selected.length > 0) {
        const base = selected.join(' ').slice(0, available).trimEnd();
        selected.length = 0;
        selected.push(`${base}…`, DETAIL_HINT);
      } else {
        selected.length = 0;
        selected.push(DETAIL_HINT);
      }
    }
  }

  return {
    text: selected.join(' '),
    sentences: selected,
    truncated,
    hadCodeBlocks,
  };
}

/**
 * Merge adjacent short spoken fragments into smoother TTS chunks to reduce
 * cloud TTS round-trips and ffmpeg startups while keeping first-chunk latency low.
 */
export function coalesceSpokenSentences(sentences, {
  firstChunkMaxChars = 40,
  minChunkChars = 22,
  maxChunkChars = 75,
} = {}) {
  const list = Array.isArray(sentences) ? sentences.map((s) => String(s || '').trim()).filter(Boolean) : [];
  if (list.length <= 1) return list;

  const merged = [];
  for (const raw of list) {
    if (merged.length === 0) {
      merged.push(raw);
      continue;
    }
    const prev = merged[merged.length - 1];
    const isFirst = merged.length === 1;
    const cap = isFirst ? firstChunkMaxChars : maxChunkChars;
    const needsJoin = prev.length < minChunkChars || raw.length < Math.floor(minChunkChars * 0.75);
    const sep = /[\p{Script=Han}。！？；，、]$/u.test(prev) && /^[\p{Script=Han}]/u.test(raw) ? '' : ' ';
    if (needsJoin && prev.length + sep.length + raw.length <= cap) {
      merged[merged.length - 1] = `${prev}${sep}${raw}`;
    } else {
      merged.push(raw);
    }
  }
  return merged;
}

const VOICE_TOOL_DISCIPLINE = '已有上下文或常识足够就直接答，不调工具；必要时独立只读查询同一步并行，常规轮次尽量≤3次。相同工具或设备调用失败不盲目重试，报错或按权限转交 Chief 一次。';
const SCREEN_HINT = '仅按明确展示请求静默调用 screen_push：图片 image、卡片 card、网页摘要 webpage；机器人小屏 target=stackchan，浏览器副屏 target=stage，仅明确要求共享电视时 target=tv。目标不明先确认，不改投，不展示隐私。清屏或撤下用原目标和 clear=true。网页聊天保留原始公网链接，口头仅简报结果。';

export const VOICE_TURN_PROMPT_PREFIX =
  '[StackChan 语音对话] 请保持正常思考深度，但回复请用自然口语、直接给结论（优先 1~3 句，避免长列表、表格和 Markdown 格式）；调用工具排查期间不要输出中间进度或英文过程说明，直接静默执行工具，最后只输出最终口语结论；如需展示长内容请简述要点并提示在网页端查看。'
  + VOICE_TOOL_DISCIPLINE
  + '（本机内置免等待语音口令：声纹「记住我的声音，我是XXX / 开启声纹过滤 / 关闭声纹过滤 / 清空声纹」、控制「大声点 / 小声点 / 换个音色 / 看我 / 回正 / 暂停 / 继续 / 闭嘴 / 新开对话 / 玩狼人杀 / 你会哪些口令」，需要深入思考时直接说「认真想想…」，用户询问用法时可直接告知。）';

export const VOICE_TURN_PROMPT_COMPACT_PREFIX =
  '[StackChan 语音对话] 自然口语简答，无 Markdown；工具调用静默执行仅说最终结论。' + VOICE_TOOL_DISCIPLINE;

const VOICE_CHIEF_ROUTING =
  '确需 Chief 只读排查才调 handoff_to_chief(scope="readonly", readonlyCategory=精确分类)：脱敏日志 log_inspection、宿主机/服务 host_service_diagnostics、设备/ASR/TTS device_asr_diagnostics、工单/PR/CI/固件状态 work_order_pr_status、代码根因/非敏感配置说明 code_config_readonly。'
  + '仅开关开启且系统核实本轮 Owner 声纹和白名单才直转；pending_approval 只说一句“请去网页「待你拍板」点一下批准”，立即结束，不重试。'
  + '查看或操作手机、改代码、修 Bug、改配置/路由、部署、重启、提 PR、写文件类 Skill 一律调 handoff_to_chief(scope="action") 提交「待你拍板」，不自行执行。';

export const VOICE_FRONT_DESK_HINT =
  '你当前作为只读语音前台运行（已启用 Skill）：非隐私只读查询和只读查询类 Skill 优先直接完成并口语总结。'
  + VOICE_CHIEF_ROUTING
  + '收到结果就简答；若指定 waitForReply=false 则零阻塞转后台并结束本轮，严禁在同一轮调用 read_chief_handoff_result 轮询等待。财务实盘、公司机密、个人隐私须网页确认，不公放敏感明细，不向公开仓库传家人姓名、住址或其他隐私。';

export const VOICE_FRONT_DESK_COMPACT_HINT =
  '只读语音前台（已启用 Skill）：非隐私只读优先直答。' + VOICE_CHIEF_ROUTING
  + '同轮不轮询。财务/隐私须网页确认，不公放、不传公开仓库。';

const PASSIVE_RULE = '仅用户明确要求安静、别插嘴、旁听或暂时休息时，才在开头加 [PASSIVE]；调音量、播放音乐、设备控制和正常问答严禁使用 [PASSIVE]。';

export const VOICE_AMBIENT_SILENT_HINT =
  '开放环境静默协议：你处于持续收音状态，并非每句话都是在和你说话。遇到旁人聊天、家人/夫妻互聊、点菜买单、打电话/语音消息或电视背景声时，请输出“[SILENT] 原因：<不超过12字>”（如“[SILENT] 原因：旁人闲聊未呼唤我”，仅用于界面透明展示，绝不会播报出声）。'
  + PASSIVE_RULE + '只有确认是在向你提问、呼唤你或延续你的话题时才正常回复。';

export const VOICE_AMBIENT_SILENT_COMPACT_HINT =
  '开放环境监听：旁人聊天/点菜买单/打电话/非对你说话时输出“[SILENT] 原因：<≤12字>”（不播报）；仅对你的提问或呼唤正常简答。' + PASSIVE_RULE;

export function isRealToolExecutionEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  if (Number(ev.totalCount) > 0 || Number(ev.activeCount) > 0) return true;
  const phase = String(ev.phase || '').trim().toLowerCase();
  if (phase === 'start' || phase === 'finish') return true;
  if (String(ev.name || '').trim()) return true;
  const label = String(ev.label || '').trim();
  if (/(?:^|：|:)\s*正在调用\s+\S/.test(label)) return true;
  return false;
}

export function buildGatewayCapabilityHint({
  smartHomeEnabled = false,
  neteaseEnabled = false,
  neteaseLoggedIn = false,
} = {}) {
  const parts = [];
  if (smartHomeEnabled) {
    parts.push('已接入米家/Home Assistant 智能家居（有 smart_home_list / smart_home_control 工具时可直接查询与控制，用户也可直接说「关电视、打开风扇、打开客厅灯、关闭空调」零延迟本地直控）');
  }
  if (neteaseEnabled) {
    const loginState = neteaseLoggedIn ? '账号已登录' : '尚未扫码登录，可在局域网 /stage/netease 页面扫码';
    parts.push(`已接入网易云音乐在线点歌（支持 music_control 工具或直接说「放一首〈歌名〉」；${loginState}）`);
  }
  return parts.length > 0 ? `（本机已启用能力：${parts.join('；')}）` : '';
}

function describeVoiceprintTurn(match) {
  if (!match) return '';
  if (['mixed_speakers', 'ambiguous_speaker', 'partial_coverage'].includes(match.reason)) {
    return '声纹有混杂、低置信或覆盖不全，请勿把全部内容归为同一人。';
  }
  if (!match.multiSpeaker && !(match.speakers?.length > 1)) return '';
  const timeline = (match.segments || []).slice(0, 8).map((segment) => {
    const name = segment.matched && segment.speakerName ? segment.speakerName : '未确认';
    const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
    return `${name}(${seconds(segment.startMs)}-${seconds(segment.endMs)}, ${segment.score.toFixed(2)})`;
  }).join(' → ');
  return `当前音频检测到多位说话人${timeline ? `，分段时间约为：${timeline}` : ''}。请勿把全部内容归为同一人。`;
}

export function buildVoiceTurnPrompt(
  transcript,
  {
    enabled = true, speakerCount = 0, formattedText = '', speakerName = '', speakerMatch = null, hasEarlierAudio = false, presetHint = '',
    capabilityHint = '', compact = false, readonlyFrontDesk = false, ambientSilent = false, listenState = '', peakRmsDb = null,
  } = {},
) {
  const clean = String(transcript || '').trim();
  const cleanFormatted = String(formattedText || '').trim();
  const cleanSpeaker = hasEarlierAudio ? '' : String(speakerMatch?.speakerName || speakerName || '').trim();
  const cleanPresetHint = String(presetHint || '').trim();
  const cleanCapabilityHint = String(capabilityHint || '').trim();
  if (!clean && !cleanFormatted) return '';
  const count = Number.isFinite(Number(speakerCount)) ? Math.floor(Number(speakerCount)) : 0;
  const isMultiSpeaker = count > 1 && Boolean(cleanFormatted);
  if (!enabled) return isMultiSpeaker ? cleanFormatted : clean;
  const basePrefix = compact ? VOICE_TURN_PROMPT_COMPACT_PREFIX : VOICE_TURN_PROMPT_PREFIX;
  const frontDeskHint = readonlyFrontDesk ? (compact ? VOICE_FRONT_DESK_COMPACT_HINT : VOICE_FRONT_DESK_HINT) : '';
  const ambientHint = ambientSilent ? (compact ? VOICE_AMBIENT_SILENT_COMPACT_HINT : VOICE_AMBIENT_SILENT_HINT) : '';
  const contextTags = [];
  if (ambientSilent && listenState) {
    contextTags.push(listenState === 'active'
      ? '当前状态：活跃对话中（接续上一轮话题或直接追问请简答；若明显转向家人闲聊、点单买吃喝、打电话，或用第三人称「他/它」向旁人议论你且未向你提问，输出 [SILENT]）'
      : '当前状态：开放环境旁听（非明确对你说话优先输出 [SILENT]）');
  }
  if (ambientSilent && typeof peakRmsDb === 'number' && Number.isFinite(peakRmsDb)) {
    contextTags.push(`音量：${peakRmsDb} dBFS`);
  }
  const contextLine = contextTags.length > 0 ? `（${contextTags.join('，')}）` : '';
  const screenHint = /屏|电视|网页|图片|卡片|展示|投放|撤下|收起|显示|screen|display|webpage|stage|\btv\b/i.test(isMultiSpeaker ? cleanFormatted : clean) ? SCREEN_HINT : '';
  const prefix = [basePrefix, frontDeskHint, ambientHint, screenHint, cleanCapabilityHint, cleanPresetHint, contextLine].filter(Boolean).join('\n');
  const voiceprintHint = describeVoiceprintTurn(speakerMatch);
  if (voiceprintHint) {
    return `${prefix}\n（${voiceprintHint}）\n\n用户语音：\n${isMultiSpeaker ? cleanFormatted : clean}`;
  }
  if (isMultiSpeaker) {
    const primaryHint = !speakerMatch && cleanSpeaker ? `(主说话人：${cleanSpeaker})` : '';
    return `${prefix}\n（注：本段语音检测到 ${count} 位说话人${primaryHint}，请结合语义区分主对话者与背景/旁人话语）\n\n用户语音：\n${cleanFormatted}`;
  }
  if (cleanSpeaker) {
    return `${prefix}\n\n用户语音（说话人：${cleanSpeaker}）：${clean}`;
  }
  return `${prefix}\n\n用户语音：${clean}`;
}

export function splitCompletedStreamingSentences(buffer, { earlySplit = false, earlyMinChars = 12 } = {}) {
  const text = String(buffer || '');
  if (!text) return { readyRaw: '', remainder: '' };

  // Never split inside an unclosed fenced code block
  const fenceMatches = text.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return { readyRaw: '', remainder: text };
  }

  const safeEarlyMinChars = Math.max(1, Math.floor(Number(earlyMinChars) || 12));
  let cutIndex = -1;
  let earlyCutIndex = -1;
  let lineStart = 0;
  let inCodeFence = false;
  for (let i = 0; i < text.length; i += 1) {
    if (text.startsWith('```', i)) {
      inCodeFence = !inCodeFence;
      i += 2;
      continue;
    }
    const ch = text[i];
    if (inCodeFence) {
      if (ch === '\n') lineStart = i + 1;
      continue;
    }
    if (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?') {
      cutIndex = i + 1;
    } else if (ch === '.' && i + 1 < text.length && /\s/.test(text[i + 1])) {
      cutIndex = i + 1;
    } else if (ch === '\n') {
      const line = text.slice(lineStart, i).trim();
      if (line.length >= 12 && /[\p{L}\p{N}]/u.test(line)) {
        cutIndex = i + 1;
      }
      lineStart = i + 1;
    } else if (earlySplit && earlyCutIndex === -1 && cutIndex === -1) {
      const isClausePunct =
        ch === '，' ||
        ch === '；' ||
        ch === '：' ||
        ((ch === ';' || ch === ':' || ch === ',') && i + 1 < text.length && /\s/.test(text[i + 1]));
      if (isClausePunct) {
        const prefix = text.slice(0, i).trim();
        if (prefix.length >= safeEarlyMinChars && /[\p{L}\p{N}]/u.test(prefix)) {
          earlyCutIndex = i + 1;
        }
      }
    }
  }

  const finalCut = cutIndex > 0 ? cutIndex : earlyCutIndex;
  if (finalCut <= 0) return { readyRaw: '', remainder: text };
  return {
    readyRaw: text.slice(0, finalCut),
    remainder: text.slice(finalCut),
  };
}

export function stripAlreadySpokenPrefix(text, spokenChunks = []) {
  let remaining = String(text || '').trim();
  if (!remaining || !Array.isArray(spokenChunks) || spokenChunks.length === 0) return remaining;
  for (const rawPrev of spokenChunks) {
    const prev = String(rawPrev || '').trim();
    if (!prev) continue;
    if (remaining === prev) return '';
    if (prev.length >= 6 && remaining.startsWith(prev)) {
      remaining = remaining.slice(prev.length).replace(/^[\s,，;；:：]+/, '').trim();
      if (!remaining) return '';
    }
  }
  return remaining;
}

export function computeStreamingFinalTail(epochFullText, finalContent) {
  const cleanFinal = String(finalContent || '');
  const epoch = String(epochFullText || '');
  if (!epoch || !cleanFinal) return '';
  if (cleanFinal.startsWith(epoch)) {
    return cleanFinal.length > epoch.length ? cleanFinal.slice(epoch.length) : '';
  }
  const trimmedEpoch = epoch.trimStart();
  const trimmedFinal = cleanFinal.trimStart();
  if (trimmedEpoch && trimmedFinal.startsWith(trimmedEpoch)) {
    return trimmedFinal.length > trimmedEpoch.length ? trimmedFinal.slice(trimmedEpoch.length) : '';
  }
  return '';
}
