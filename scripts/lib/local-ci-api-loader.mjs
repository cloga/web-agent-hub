import fs from 'node:fs';
import path from 'node:path';

const loaderNames = new Set(['require', 'createRequire', '_load', 'getBuiltinModule']);
const regexBeforeKeywords = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof',
  'yield', 'await', 'in', 'instanceof', 'new', 'of', 'else', 'do',
]);
const multiCharOps = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '==', '!=', '<=', '>=', '<<', '>>', '**', '++', '--', '&&', '||', '??', '?.', '=>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

function isIdStart(ch) {
  return ch === '$' || ch === '_' || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
    (ch.charCodeAt(0) >= 0x80 && /[\p{ID_Start}]/u.test(ch));
}

function isIdPart(ch) {
  return isIdStart(ch) || (ch >= '0' && ch <= '9') ||
    (ch.charCodeAt(0) >= 0x80 && /[\p{ID_Continue}\u200C\u200D]/u.test(ch));
}

function decodeEscape(source, index) {
  const ch = source[index];
  if (ch === undefined) return { error: 'unterminated escape' };
  if (ch === 'n') return { value: '\n', next: index + 1 };
  if (ch === 'r') return { value: '\r', next: index + 1 };
  if (ch === 't') return { value: '\t', next: index + 1 };
  if (ch === 'b') return { value: '\b', next: index + 1 };
  if (ch === 'f') return { value: '\f', next: index + 1 };
  if (ch === 'v') return { value: '\v', next: index + 1 };
  if (ch === '0' && !(source[index + 1] >= '0' && source[index + 1] <= '9')) return { value: '\0', next: index + 1 };
  if (ch === '\n') return { value: '', next: index + 1 };
  if (ch === '\r') return { value: '', next: source[index + 1] === '\n' ? index + 2 : index + 1 };
  if (ch === 'x') {
    const hex = source.slice(index + 1, index + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return { error: 'invalid hex escape' };
    return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 3 };
  }
  if (ch === 'u') {
    if (source[index + 1] === '{') {
      const end = source.indexOf('}', index + 2);
      if (end === -1) return { error: 'unterminated unicode escape' };
      const hex = source.slice(index + 2, end);
      if (!/^[0-9a-fA-F]+$/.test(hex)) return { error: 'invalid unicode escape' };
      const codePoint = parseInt(hex, 16);
      if (codePoint > 0x10ffff) return { error: 'invalid unicode code point' };
      return { value: String.fromCodePoint(codePoint), next: end + 1 };
    }
    const hex = source.slice(index + 1, index + 5);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { error: 'invalid unicode escape' };
    return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 5 };
  }
  return { value: ch, next: index + 1 };
}

function canPrecedeRegex(prev) {
  if (!prev) return true;
  if (prev.type === 'identifier') return regexBeforeKeywords.has(prev.value);
  if (prev.type === 'number' || prev.type === 'string' || prev.type === 'template_static' ||
      prev.type === 'template_tail' || prev.type === 'regex') return false;
  if (prev.type === 'punct') {
    return ![']', '++', '--'].includes(prev.value) && prev.value !== ')';
  }
  return true;
}

export function tokenizeJs(source) {
  const tokens = [];
  const templateStack = [];
  let i = 0;
  const len = source.length;
  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n');
    i = nl === -1 ? len : nl + 1;
  }

  const scanTemplate = (isHead) => {
    let value = '';
    while (i < len) {
      const ch = source[i];
      if (ch === '`') {
        i += 1;
        tokens.push({ type: isHead ? 'template_static' : 'template_tail', value });
        return null;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        tokens.push({ type: isHead ? 'template_head' : 'template_middle', value });
        templateStack.push(0);
        return null;
      }
      if (ch === '\\') {
        const decoded = decodeEscape(source, i + 1);
        if (decoded.error) return decoded.error;
        value += decoded.value;
        i = decoded.next;
        continue;
      }
      value += ch;
      i += 1;
    }
    return 'unterminated template literal';
  };

  while (i < len) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v' || ch === '\uFEFF') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return { error: 'unterminated block comment' };
      i = end + 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      i += 1;
      let start = i;
      let value = '';
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === quote) {
          if (i > start) value += source.slice(start, i);
          i += 1;
          closed = true;
          break;
        }
        if (c === '\n' || c === '\r') return { error: 'unterminated string literal' };
        if (c === '\\') {
          if (i > start) value += source.slice(start, i);
          const decoded = decodeEscape(source, i + 1);
          if (decoded.error) return { error: decoded.error };
          value += decoded.value;
          i = decoded.next;
          start = i;
          continue;
        }
        i += 1;
      }
      if (!closed) return { error: 'unterminated string literal' };
      tokens.push({ type: 'string', value });
      continue;
    }
    if (ch === '`') {
      i += 1;
      const err = scanTemplate(true);
      if (err) return { error: err };
      continue;
    }
    if (ch === '}' && templateStack.length > 0 && templateStack[templateStack.length - 1] === 0) {
      templateStack.pop();
      i += 1;
      const err = scanTemplate(false);
      if (err) return { error: err };
      continue;
    }
    if (ch === '/' && canPrecedeRegex(tokens[tokens.length - 1])) {
      i += 1;
      let inClass = false;
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\n' || c === '\r') break;
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return { error: 'unterminated regex literal' };
      while (i < len && isIdPart(source[i])) i += 1;
      tokens.push({ type: 'regex', value: '/' });
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && source[i + 1] >= '0' && source[i + 1] <= '9')) {
      const start = i;
      if (ch === '0' && /[xXbBoO]/.test(source[i + 1] || '')) {
        i += 2;
        while (i < len && /[0-9a-fA-F_]/.test(source[i])) i += 1;
      } else {
        while (i < len && /[0-9_]/.test(source[i])) i += 1;
        if (source[i] === '.') {
          i += 1;
          while (i < len && /[0-9_]/.test(source[i])) i += 1;
        }
        if (source[i] === 'e' || source[i] === 'E') {
          i += 1;
          if (source[i] === '+' || source[i] === '-') i += 1;
          while (i < len && /[0-9_]/.test(source[i])) i += 1;
        }
      }
      if (source[i] === 'n') i += 1;
      tokens.push({ type: 'number', value: source.slice(start, i) });
      continue;
    }
    if (isIdStart(ch) || (ch === '\\' && source[i + 1] === 'u')) {
      let start = i;
      let value = '';
      while (i < len) {
        if (source[i] === '\\' && source[i + 1] === 'u') {
          if (i > start) value += source.slice(start, i);
          const decoded = decodeEscape(source, i + 1);
          if (decoded.error) return { error: decoded.error };
          value += decoded.value;
          i = decoded.next;
          start = i;
        } else if (isIdPart(source[i])) {
          i += 1;
        } else {
          break;
        }
      }
      if (i > start) value += source.slice(start, i);
      tokens.push({ type: 'identifier', value });
      continue;
    }
    if (ch === '{' && templateStack.length > 0) {
      templateStack[templateStack.length - 1] += 1;
      tokens.push({ type: 'punct', value: '{' });
      i += 1;
      continue;
    }
    if (ch === '}' && templateStack.length > 0) {
      templateStack[templateStack.length - 1] -= 1;
      tokens.push({ type: 'punct', value: '}' });
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === '{' || ch === '}' ||
        ch === ',' || ch === ';' || ch === ':' || ch === '~') {
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }
    let matched = '';
    for (const op of multiCharOps) {
      if (source.startsWith(op, i)) {
        matched = op;
        break;
      }
    }
    if (matched) {
      tokens.push({ type: 'punct', value: matched });
      i += matched.length;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i += 1;
  }
  if (templateStack.length > 0) return { error: 'unterminated template expression' };
  return { tokens };
}

function isStaticString(token) {
  return Boolean(token && (token.type === 'string' || token.type === 'template_static'));
}

function isStaticSingleArgCall(tokens, openParenIndex) {
  return tokens[openParenIndex]?.type === 'punct' && tokens[openParenIndex].value === '(' &&
    isStaticString(tokens[openParenIndex + 1]) &&
    tokens[openParenIndex + 2]?.type === 'punct' && tokens[openParenIndex + 2].value === ')';
}

export function hasUnresolvedApiLoader(source) {
  const lexed = tokenizeJs(source);
  if (lexed.error) return { unresolved: true, reason: lexed.error };
  const { tokens } = lexed;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (token.type === 'punct' && token.value === '[') {
      if (isStaticString(next) && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === ']' &&
          loaderNames.has(next.value)) {
        return { unresolved: true, reason: `computed loader access ['${next.value}']` };
      }
      if (prev?.type === 'identifier' && (prev.value === 'module' || prev.value === 'Module')) {
        return { unresolved: true, reason: 'computed module loader access' };
      }
      continue;
    }

    if (token.type !== 'identifier') continue;

    if (token.value === 'createRequire' || token.value === 'getBuiltinModule') {
      return { unresolved: true, reason: token.value };
    }

    if (token.value === '_load') {
      if (next?.type === 'punct' && next.value === '(') {
        return { unresolved: true, reason: '_load(' };
      }
      continue;
    }

    if (token.value === 'require') {
      if (next?.type === 'punct' && next.value === '(') {
        if (isStaticSingleArgCall(tokens, i + 1)) continue;
        return { unresolved: true, reason: 'dynamic require(...)' };
      }
      if (next?.type === 'punct' && next.value === '.' &&
          tokens[i + 2]?.type === 'identifier' && tokens[i + 2].value === 'resolve') {
        if (isStaticSingleArgCall(tokens, i + 3)) continue;
        return { unresolved: true, reason: 'dynamic require.resolve' };
      }
      return { unresolved: true, reason: 'aliased or non-static require' };
    }

    if (token.value === 'import') {
      if (prev?.type === 'punct' && prev.value === '.') continue;
      if (next?.type === 'punct' && next.value === '(') {
        if (isStaticSingleArgCall(tokens, i + 1)) continue;
        return { unresolved: true, reason: 'dynamic import(...)' };
      }
      if (next?.type === 'punct' && next.value === '.' &&
          tokens[i + 2]?.type === 'identifier' && tokens[i + 2].value === 'meta' &&
          tokens[i + 3]?.type === 'punct' && tokens[i + 3].value === '.' &&
          tokens[i + 4]?.type === 'identifier' && tokens[i + 4].value === 'resolve') {
        if (isStaticSingleArgCall(tokens, i + 5)) continue;
        return { unresolved: true, reason: 'dynamic import.meta.resolve' };
      }
    }
  }
  return { unresolved: false };
}

export function scanApiLoaders(root, dirs = ['api/src', 'api/test']) {
  const flagged = [];
  let scannedAnyDir = false;
  const visit = (absDir, relDir) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const absPath = path.join(absDir, entry.name);
      const relPath = `${relDir}/${entry.name}`;
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) {
        if (!visit(absPath, relPath)) return false;
        continue;
      }
      if (!entry.isFile() || !/\.(?:js|mjs|cjs)$/i.test(entry.name)) continue;
      const result = hasUnresolvedApiLoader(fs.readFileSync(absPath, 'utf8'));
      if (result.unresolved) flagged.push(relPath);
    }
    return true;
  };

  for (const relDir of dirs) {
    const absDir = path.join(root, relDir);
    const stat = fs.lstatSync(absDir, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory()) return null;
    scannedAnyDir = true;
    try {
      if (!visit(absDir, relDir)) return null;
    } catch {
      return null;
    }
  }
  return scannedAnyDir ? flagged.sort() : null;
}
