const DETAIL_HINT = '详细内容请在网页端查看。';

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

export function extractSpokenSentences(markdown, { maxChars = 600, maxSentences = 8 } = {}) {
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

  const limitSentences = Math.max(1, Number.isFinite(maxSentences) ? Math.floor(maxSentences) : 8);
  const limitChars = Math.max(1, Number.isFinite(maxChars) ? Math.floor(maxChars) : 600);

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
