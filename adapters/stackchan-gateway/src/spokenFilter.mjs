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

const VOICE_SPEECH = '口语简答，禁念内部术语/英文标识符/工具名(Chief/stage/workOrder/工单/turnId)。审批说“请在网页端确认”。后台只说“我在后台查，查好后我会主动告诉你”。';
const VOICE_TOOL_DISCIPLINE = '状态:get_quick_summary；本机轻查并行grep/glob/view直答，深查start_background_research即止。不盲目重试。';
const SCREEN_HINT = '静默 screen_push：image、card、webpage（保留原始公网链接），摄像头/小车第一视角 kind="camera"。口语称“我自己的小屏”（快照/刷新 target=stackchan）、“电脑网页画面”（实时 target=stage），仅明确要求共享到“电视”才用 target=tv。禁说“副屏”或“stage”。屏不明用这三种称呼简短确认，源不明也先确认，不改投、不泄密；停播清屏原目标 clear=true。';

export const VOICE_TURN_PROMPT_PREFIX =
  '[StackChan 语音对话] 保持正常思考深度，静默执行工具，只说结论（优先 1~3 句，省略过程、列表、表格和 Markdown），长文简述要点并提示看网页。'
  + VOICE_SPEECH + VOICE_TOOL_DISCIPLINE
  + '（本机内置免等待语音口令：待机「进入待机 / 保持安静」不断开收音，「你好小智 / 退出待机」恢复对话；设备「休眠」会断开。声纹「记住我的声音，我是XXX / 开启声纹过滤 / 关闭声纹过滤 / 清空声纹」、控制「大声点 / 小声点 / 换个音色 / 看我 / 回正 / 暂停 / 继续 / 闭嘴 / 新开对话 / 玩狼人杀 / 你会哪些口令」，需要深入思考时直接说「认真想想…」，用户询问用法时可直接告知。）';

export const VOICE_TURN_PROMPT_COMPACT_PREFIX =
  '[StackChan 语音对话] ' + VOICE_SPEECH + VOICE_TOOL_DISCIPLINE;

const VOICE_CHIEF_ROUTING =
  '闲聊免工具；本机代码/配置轻查不转Chief，禁串行，每步并行≤3次；多文件深查异步即止，自动播报，勿让追问。'
  + '仅跨机/多节点/Chief 台账诊断调一次handoff_to_chief(scope="readonly",readonlyCategory=log_inspection|host_service_diagnostics|device_asr_diagnostics|work_order_pr_status)，慢查加waitForReply=false。'
  + '仅Owner 声纹+白名单直转；pending_approval去网页「待你拍板」批准即止。'
  + '手机、改代码/配置、部署、重启、提PR、写文件只调handoff_to_chief(scope="action")交「待你拍板」，禁自行执行。';

export const VOICE_FRONT_DESK_HINT =
  '只读语音前台（已启用 Skill）：非隐私只读查询类 Skill 优先直答。'
  + VOICE_CHIEF_ROUTING
  + '异步提交后简报即止，严禁在同一轮调用 read_chief_handoff_result 轮询。财务实盘、公司机密、个人隐私须网页确认，不公放敏感明细，不向公开仓库传隐私。';

export const VOICE_FRONT_DESK_COMPACT_HINT =
  '只读语音前台（已启用 Skill）：' + VOICE_CHIEF_ROUTING
  + '不轮询。财务/机密/隐私须网页确认，不公放、不传公开仓库。';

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
  const screenHint = /屏|电视|网页|电脑画面|图片|卡片|展示|投放|撤下|收起|显示|摄像头|第一视角|停播|screen|display|webpage|camera|stage|\btv\b/i.test(isMultiSpeaker ? cleanFormatted : clean) ? SCREEN_HINT : '';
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
