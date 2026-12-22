(function (root) {
  'use strict';

  function formatCodeLangLabel(rawLang) {
    const key = String(rawLang || '').trim().toLowerCase();
    if (!key || key === 'code' || key === 'text' || key === 'txt' || key === 'plaintext') return 'TEXT';
    const map = {
      json: 'JSON',
      jsonc: 'JSONC',
      json5: 'JSON5',
      js: 'JavaScript',
      mjs: 'JavaScript',
      cjs: 'JavaScript',
      javascript: 'JavaScript',
      jsx: 'JSX',
      ts: 'TypeScript',
      typescript: 'TypeScript',
      tsx: 'TSX',
      py: 'Python',
      python: 'Python',
      sh: 'Shell',
      bash: 'Bash',
      zsh: 'Zsh',
      shell: 'Shell',
      ps1: 'PowerShell',
      pwsh: 'PowerShell',
      powershell: 'PowerShell',
      cmd: 'CMD',
      bat: 'Batch',
      yml: 'YAML',
      yaml: 'YAML',
      toml: 'TOML',
      ini: 'INI',
      xml: 'XML',
      html: 'HTML',
      htm: 'HTML',
      svg: 'SVG',
      css: 'CSS',
      scss: 'SCSS',
      sql: 'SQL',
      md: 'Markdown',
      markdown: 'Markdown',
      cs: 'C#',
      csharp: 'C#',
      cpp: 'C++',
      cxx: 'C++',
      c: 'C',
      go: 'Go',
      rs: 'Rust',
      rust: 'Rust',
      java: 'Java',
      kt: 'Kotlin',
      swift: 'Swift',
      rb: 'Ruby',
      ruby: 'Ruby',
      php: 'PHP',
      diff: 'Diff',
      patch: 'Diff',
      dockerfile: 'Dockerfile',
      docker: 'Dockerfile',
      graphql: 'GraphQL',
      gql: 'GraphQL',
      http: 'HTTP',
      csv: 'CSV',
    };
    if (map[key]) return map[key];
    return key.length <= 4 ? key.toUpperCase() : key;
  }

  function createCodeCopyIconSvg(copied = false) {
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (copied) {
      const poly = document.createElementNS(svgNs, 'polyline');
      poly.setAttribute('points', '20 6 9 17 4 12');
      svg.appendChild(poly);
    } else {
      const rect = document.createElementNS(svgNs, 'rect');
      rect.setAttribute('x', '9');
      rect.setAttribute('y', '9');
      rect.setAttribute('width', '13');
      rect.setAttribute('height', '13');
      rect.setAttribute('rx', '2');
      rect.setAttribute('ry', '2');
      const path = document.createElementNS(svgNs, 'path');
      path.setAttribute('d', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1');
      svg.appendChild(rect);
      svg.appendChild(path);
    }
    return svg;
  }

  const CODE_KEYWORDS = new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'def', 'del', 'delete', 'do', 'elif', 'else', 'enum', 'except', 'export',
    'extends', 'finally', 'fn', 'for', 'from', 'func', 'function', 'global', 'goto', 'if',
    'implements', 'import', 'in', 'instanceof', 'interface', 'is', 'lambda', 'let', 'local',
    'loop', 'match', 'mut', 'namespace', 'new', 'nonlocal', 'not', 'of', 'or', 'package',
    'param', 'pass', 'private', 'protected', 'pub', 'public', 'raise', 'readonly', 'return',
    'self', 'static', 'struct', 'super', 'switch', 'then', 'this', 'throw', 'trait', 'try',
    'type', 'typeof', 'use', 'using', 'var', 'void', 'while', 'with', 'yield', 'fi', 'done',
    'esac', 'foreach', 'and', 'as', 'assert', 'begin', 'end', 'module', 'override', 'sealed',
  ]);

  const CODE_LITERALS = new Set([
    'true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'NaN', 'Infinity',
  ]);

  function highlightCodeToElement(codeEl, codeText, rawLang, options = {}) {
    codeEl.textContent = '';
    const src = String(codeText || '');
    if (!src) return;
    const lang = String(rawLang || '').trim().toLowerCase();
    if (!lang || lang === 'code' || lang === 'text' || lang === 'txt' || lang === 'plaintext'
        || src.length > 40000 || (options.isStreaming && src.length > 8000)) {
      codeEl.textContent = src;
      return;
    }

    const frag = document.createDocumentFragment();
    const push = (text, cls) => {
      if (!text) return;
      if (!cls) {
        frag.appendChild(document.createTextNode(text));
      } else {
        const span = document.createElement('span');
        span.className = `hl-${cls}`;
        span.textContent = text;
        frag.appendChild(span);
      }
    };

    if (lang === 'diff' || lang === 'patch') {
      const diffLines = src.split('\n');
      diffLines.forEach((ln, idx) => {
        if (idx > 0) push('\n', '');
        if (/^\+(?!\+\+)/.test(ln)) push(ln, 'tag');
        else if (/^-(?!--)/.test(ln)) push(ln, 'del');
        else if (/^@@/.test(ln)) push(ln, 'fn');
        else if (/^(?:diff |index |\+\+\+|---)/.test(ln)) push(ln, 'comment');
        else push(ln, '');
      });
      codeEl.appendChild(frag);
      return;
    }

    if (lang === 'json' || lang === 'jsonc' || lang === 'json5') {
      const re = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;
      let last = 0;
      let m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) push(src.slice(last, m.index), '');
        const tok = m[0];
        if (tok.startsWith('//') || tok.startsWith('/*')) {
          push(tok, 'comment');
        } else if (tok.startsWith('"')) {
          const after = src.slice(re.lastIndex);
          push(tok, /^\s*:/.test(after) ? 'key' : 'str');
        } else if (tok === 'true' || tok === 'false' || tok === 'null') {
          push(tok, 'lit');
        } else {
          push(tok, 'num');
        }
        last = re.lastIndex;
      }
      if (last < src.length) push(src.slice(last), '');
      codeEl.appendChild(frag);
      return;
    }

    if (lang === 'yml' || lang === 'yaml') {
      const ymlLines = src.split('\n');
      ymlLines.forEach((ln, idx) => {
        if (idx > 0) push('\n', '');
        const trimmed = ln.trimStart();
        if (trimmed.startsWith('#')) {
          push(ln, 'comment');
          return;
        }
        const km = ln.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:)(.*)$/);
        if (km) {
          push(km[1], '');
          push(km[2], 'key');
          push(km[3], '');
          const rest = km[4];
          const valTrim = rest.trim();
          if (!valTrim) push(rest, '');
          else if (/^['"]/.test(valTrim)) push(rest, 'str');
          else if (/^(?:true|false|null|yes|no|~)$/i.test(valTrim)) push(rest, 'lit');
          else if (/^-?\d+(?:\.\d+)?$/.test(valTrim)) push(rest, 'num');
          else push(rest, '');
        } else {
          push(ln, '');
        }
      });
      codeEl.appendChild(frag);
      return;
    }

    if (lang === 'html' || lang === 'htm' || lang === 'xml' || lang === 'svg') {
      const re = /<!--[\s\S]*?-->|<\/?[A-Za-z][\w:-]*|\b[A-Za-z_:][\w:.-]*(?=\s*=)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
      let last = 0;
      let m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) push(src.slice(last, m.index), '');
        const tok = m[0];
        if (tok.startsWith('<!--')) push(tok, 'comment');
        else if (tok.startsWith('<')) push(tok, 'tag');
        else if (tok.startsWith('"') || tok.startsWith("'")) push(tok, 'str');
        else push(tok, 'key');
        last = re.lastIndex;
      }
      if (last < src.length) push(src.slice(last), '');
      codeEl.appendChild(frag);
      return;
    }

    if (lang === 'sql') {
      const re = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\b(?:SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|CROSS|ON|GROUP|BY|ORDER|LIMIT|OFFSET|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|ALTER|DROP|TABLE|INDEX|VIEW|AS|AND|OR|NOT|IN|IS|NULL|TRUE|FALSE|DISTINCT|HAVING|UNION|ALL|CASE|WHEN|THEN|ELSE|END|COUNT|SUM|AVG|MIN|MAX|WITH|DESC|ASC|EXISTS|LIKE|BETWEEN)\b|\b\d+(?:\.\d+)?\b/gi;
      let last = 0;
      let m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) push(src.slice(last, m.index), '');
        const tok = m[0];
        if (tok.startsWith('--') || tok.startsWith('/*')) push(tok, 'comment');
        else if (tok.startsWith("'")) push(tok, 'str');
        else if (/^\d/.test(tok)) push(tok, 'num');
        else push(tok, 'kw');
        last = re.lastIndex;
      }
      if (last < src.length) push(src.slice(last), '');
      codeEl.appendChild(frag);
      return;
    }

    const hashCommentLangs = new Set([
      'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'ps1', 'pwsh', 'powershell',
      'rb', 'ruby', 'dockerfile', 'docker', 'toml', 'ini',
    ]);
    const re = hashCommentLangs.has(lang)
      ? /#[^\n]*|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\$[A-Za-z_][\w]*|\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b[A-Za-z_][\w]*\b/g
      : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b[A-Za-z_$][\w$]*\b/g;
    let last = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) push(src.slice(last, m.index), '');
      const tok = m[0];
      if (tok.startsWith('//') || tok.startsWith('/*') || tok.startsWith('#')) {
        push(tok, 'comment');
      } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
        push(tok, 'str');
      } else if (tok.startsWith('$')) {
        const lower = tok.toLowerCase();
        push(tok, (lower === '$true' || lower === '$false' || lower === '$null') ? 'lit' : 'key');
      } else if (/^\d/.test(tok)) {
        push(tok, 'num');
      } else if (CODE_LITERALS.has(tok)) {
        push(tok, 'lit');
      } else if (CODE_KEYWORDS.has(tok)) {
        push(tok, 'kw');
      } else if (src[re.lastIndex] === '(') {
        push(tok, 'fn');
      } else {
        push(tok, '');
      }
      last = re.lastIndex;
    }
    if (last < src.length) push(src.slice(last), '');
    codeEl.appendChild(frag);
  }

  root.HubCodeHighlight = {
    formatCodeLangLabel,
    createCodeCopyIconSvg,
    highlightCodeToElement,
  };
})(window);
