(() => {
  'use strict';

  function createNavigationLink(href) {
    const link = document.createElement('a');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function isMarkdownWebUrl(target, { readOnly } = {}) {
    if (!/^https?:\/\/[^\s<>`\\\x00-\x1f\x7f]+$/i.test(target) || !URL.canParse(target)) return false;
    if (!readOnly) return true;
    const { username, password } = new URL(target);
    return !username && !password;
  }

  function trimBareUrl(candidate) {
    const pairs = { '(': ')', '[': ']', '{': '}' };
    const stack = [];
    const matchedClosers = new Set();
    for (let i = 0; i < candidate.length; i += 1) {
      const char = candidate[i];
      if (pairs[char]) stack.push(pairs[char]);
      else if (char === stack.at(-1)) {
        stack.pop();
        matchedClosers.add(i);
      }
    }
    let end = candidate.length;
    while (end && (/[.,;:!?]/.test(candidate[end - 1])
      || (/[)\]}]/.test(candidate[end - 1]) && !matchedClosers.has(end - 1)))) end -= 1;
    return candidate.slice(0, end);
  }

  function readMarkdownDestination(text, start) {
    if (text[start] === '<') {
      const angle = /^<([^<>\r\n]+)>\)/.exec(text.slice(start));
      return angle && { start: start + 1, end: start + 1 + angle[1].length, next: start + angle[0].length, angled: true };
    }
    let depth = 0;
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (char === '\r' || char === '\n') break;
      if (char === '(') depth += 1;
      if (char === ')') {
        if (!depth) return { start, end: i, next: i + 1 };
        depth -= 1;
      }
    }
    return null;
  }

  function appendMarkdownText(parent, text, plainText) {
    if (!text) return;
    const lines = plainText ? [text] : text.split('\n');
    lines.forEach((line, i) => {
      if (i) parent.appendChild(document.createElement('br'));
      if (line) parent.appendChild(document.createTextNode(line));
    });
  }

  function isTableEscaped(text, index) {
    let start = index;
    while (text[start - 1] === '\\') start -= 1;
    return (index - start) % 2 === 1;
  }

  function inlineCodeSpans(text) {
    const spans = new Map();
    if (!text.includes('`')) return spans;
    const runs = [...text.matchAll(/`+/g)].map(({ 0: ticks, index }) => ({ index, length: ticks.length }));
    const nextByLength = new Map();
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const run = runs[i];
      run.opening = run.index + Number(isTableEscaped(text, run.index));
      run.close = nextByLength.get(run.index + run.length - run.opening);
      nextByLength.set(run.length, run.index);
    }
    let end = 0;
    for (const { index, length, opening, close } of runs) {
      if (index < end || close === undefined) continue;
      const openEnd = index + length;
      end = close + openEnd - opening;
      spans.set(opening, { openEnd, close, end });
    }
    return spans;
  }

  function maskInlineCodeContents(text, spans) {
    if (!spans.size) return text;
    // Keep token offsets so the inline renderer can recover the original text.
    const parts = [];
    let start = 0;
    for (const { openEnd, close } of spans.values()) {
      parts.push(text.slice(start, openEnd), '\0'.repeat(close - openEnd));
      start = close;
    }
    return parts.join('') + text.slice(start);
  }

  function appendInlineCodeLabel(parent, text) {
    let start = 0;
    for (const [opening, { openEnd, close, end }] of inlineCodeSpans(text)) {
      appendMarkdownText(parent, text.slice(start, opening), false);
      const code = document.createElement('code');
      code.textContent = text.slice(openEnd, close).replace(/\n/g, ' ');
      parent.appendChild(code);
      start = end;
    }
    appendMarkdownText(parent, text.slice(start), false);
  }

  function splitTableRow(line) {
    const text = line.trim();
    const spans = inlineCodeSpans(text);
    const cells = [];
    let cell = '';
    let hasPipe = false;
    let trailingPipe = false;
    for (let i = 0; i < text.length;) {
      const span = spans.get(i);
      trailingPipe = false;
      if (span) {
        cell += text.slice(i, span.end);
        i = span.end;
      } else if (text[i] === '\\' && /[\\|`]/.test(text[i + 1] || '')) {
        cell += text[i + 1] === '|' ? '|' : text.slice(i, i + 2);
        i += 2;
      } else if (text[i] === '`') {
        do {
          cell += text[i++];
        } while (text[i] === '`');
      } else if (text[i] === '|') {
        hasPipe = true;
        trailingPipe = i === text.length - 1;
        if (i > 0) cells.push(cell.trim());
        cell = '';
        i += 1;
      } else {
        cell += text[i++];
      }
    }
    if (!trailingPipe) cells.push(cell.trim());
    return { cells, hasPipe };
  }

  function parseTableHeader(header, delimiter) {
    if (!header?.includes('|') || !delimiter?.includes('|')) return null;
    const separators = splitTableRow(delimiter);
    if (!separators.hasPipe || !separators.cells.length || !separators.cells.every((cell) => /^:?-+:?$/.test(cell))) return null;
    const { cells: headers, hasPipe } = splitTableRow(header);
    if (!hasPipe || headers.length !== separators.cells.length) return null;
    const aligns = separators.cells.map((cell) => cell.endsWith(':')
      ? (cell.startsWith(':') ? 'center' : 'right')
      : 'left');
    return { headers, aligns };
  }

  function matchMarkdownFence(line) {
    const match = line.match(/^([ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/);
    return match?.[2][0] === '`' && match[3].includes('`') ? null : match;
  }

  function markdownFenceClose(fence) {
    return new RegExp(`^\\s*${fence[2][0]}{${fence[2].length},}\\s*$`);
  }

  function createMarkdownRenderer(deps = {}) {
    const {
      buildInlineImageNode,
      requestHostFileDownload,
      copyRawText,
      supportsFileFetch,
    } = deps;

    const formatCodeLangLabel = (rawLang) => window.HubCodeHighlight.formatCodeLangLabel(rawLang);
    const createCodeCopyIconSvg = (copied = false) => window.HubCodeHighlight.createCodeCopyIconSvg(copied);
    const highlightCodeToElement = (codeEl, codeText, rawLang, options = {}) =>
      window.HubCodeHighlight.highlightCodeToElement(codeEl, codeText, rawLang, options);

    function appendExplicitMarkdown(parent, token, target, angled, attachments, options) {
      const image = token.startsWith('!');
      const label = token.slice(image ? 2 : 1, -2);
      if (isMarkdownWebUrl(target, options) && (!image || (!options.readOnly && !options.plainText))) {
        if (image) {
          if (typeof buildInlineImageNode === 'function') {
            parent.appendChild(buildInlineImageNode(label.trim(), target, attachments, options));
          } else {
            const a = createNavigationLink(target);
            a.className = 'inline-file-link';
            a.textContent = `🖼️ ${label.trim() || '图片'}`;
            parent.appendChild(a);
          }
        } else {
          const link = createNavigationLink(target);
          if (options.plainText) link.textContent = label;
          else appendInlineCodeLabel(link, label);
          parent.appendChild(link);
        }
        return true;
      }
      if (options.plainText) return false;
      if (options.readOnly || (typeof supportsFileFetch === 'function' && !supportsFileFetch(options))) {
        appendInlineCodeLabel(parent, label || (image ? '图片' : ''));
        return true;
      }
      const drivePath = /^[a-z]:[\\/]/i.test(target);
      if (!target || (!drivePath && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target))) return false;
      if (image) {
        if (typeof buildInlineImageNode === 'function') {
          parent.appendChild(buildInlineImageNode(label.trim(), target, attachments, options));
        } else {
          appendInlineCodeLabel(parent, label || '图片');
        }
      } else if (angled || drivePath || target.startsWith('/') || /^[^\s<>]+\.(?:png|jpe?g|webp|gif|pdf|docx?|pptx?|xlsx?|html?|csv|md|txt|zip)$/i.test(target)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'inline-file-link';
        btn.title = `点击下载本地文件：${target}`;
        btn.textContent = '📄 ';
        appendInlineCodeLabel(btn, label);
        btn.addEventListener('click', () => {
          if (typeof requestHostFileDownload === 'function') {
            requestHostFileDownload(target, attachments, btn, options);
          }
        });
        const previewKind = window.HubDocumentPreview?.detectPreviewKind?.(null, target);
        if (previewKind && typeof requestHostFileDownload === 'function') {
          const group = document.createElement('span');
          group.className = 'attachment-item-group';
          const previewBtn = document.createElement('button');
          previewBtn.type = 'button';
          previewBtn.className = 'attachment-preview-btn';
          previewBtn.dataset.docPreviewBtn = previewKind;
          previewBtn.textContent = '预览';
          previewBtn.setAttribute('aria-label', `预览 ${label || target}`);
          previewBtn.addEventListener('click', () => {
            requestHostFileDownload(target, attachments, previewBtn, { ...options, preview: true });
          });
          group.append(btn, previewBtn);
          parent.appendChild(group);
        } else {
          parent.appendChild(btn);
        }
      } else {
        return false;
      }
      return true;
    }

    function appendInlineMarkdown(parent, text, attachments = [], depth = 0, options = {}) {
      // Code, explicit Markdown, and raw tags take precedence over autolinks.
      const tokenRe = /`+|\*\*[^*\r\n]+\*\*|\*[^*\r\n]+\*|!?\[(?:[^[\]\r\n]|\[[^[\]\r\n]*\])*\]\(|<(?<angle>https?:\/\/[^\s<>`\x00]+)>|<\/?[a-z][\w:-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>|\b(?:javascript|vbscript|data|file|ftp|mailto):[^\s<>`\x00]*|(?<bare>\bhttps?:\/\/[^\s<>`"'\\\x00。．，、；：！？…）】」』》〉”’]+)/gi;
      const codeSpans = inlineCodeSpans(text);
      const inlineText = maskInlineCodeContents(text, codeSpans);
      let last = 0;
      let match;
      while ((match = tokenRe.exec(inlineText)) !== null) {
        appendMarkdownText(parent, text.slice(last, match.index), options.plainText);
        const tok = text.slice(match.index, tokenRe.lastIndex);
        const { angle, bare } = match.groups;
        if (tok.startsWith('`')) {
          const opening = match.index + Number(isTableEscaped(text, match.index));
          const span = codeSpans.get(opening);
          if (span) tokenRe.lastIndex = span.end;
          if (span && !options.plainText) {
            appendMarkdownText(parent, text.slice(match.index, opening), false);
            const code = Object.assign(document.createElement('code'), { textContent: text.slice(span.openEnd, span.close).replace(/\n/g, ' ') });
            const url = code.textContent.trim();
            const link = !/[{}"']/.test(url) && isMarkdownWebUrl(url, options) ? createNavigationLink(url) : null;
            if (link) { link.appendChild(code); parent.appendChild(link); } else parent.appendChild(code);
          } else {
            appendMarkdownText(parent, text.slice(match.index, tokenRe.lastIndex), options.plainText);
          }
        } else if (tok.startsWith('*')) {
          const delimiter = tok.startsWith('**') ? '**' : '*';
          const inner = tok.slice(delimiter.length, -delimiter.length);
          const wrap = options.plainText ? parent : document.createElement(delimiter === '**' ? 'strong' : 'em');
          if (options.plainText) appendMarkdownText(parent, delimiter, true);
          if (depth < 3) appendInlineMarkdown(wrap, inner, attachments, depth + 1, options);
          else appendMarkdownText(wrap, inner, options.plainText);
          if (options.plainText) appendMarkdownText(parent, delimiter, true);
          else parent.appendChild(wrap);
        } else if (angle || bare) {
          const url = angle || trimBareUrl(bare);
          if (isMarkdownWebUrl(url, options)) {
            const link = createNavigationLink(url);
            link.textContent = url;
            parent.appendChild(link);
            if (bare) tokenRe.lastIndex = match.index + url.length;
          } else {
            appendMarkdownText(parent, tok, options.plainText);
          }
        } else if (tok.startsWith('[') || tok.startsWith('![')) {
          const destination = readMarkdownDestination(inlineText, tokenRe.lastIndex);
          if (!destination) {
            appendMarkdownText(parent, tok, options.plainText);
          } else {
            const { start, end, next, angled } = destination;
            const rawTarget = text.slice(start, end);
            tokenRe.lastIndex = next;
            if (rawTarget !== inlineText.slice(start, end)
              || !appendExplicitMarkdown(parent, tok, rawTarget.trim(), angled, attachments, options)) {
              const literal = text.slice(match.index, next);
              if (options.plainText) appendMarkdownText(parent, literal, true);
              else appendInlineCodeLabel(parent, literal);
            }
          }
        } else {
          appendMarkdownText(parent, tok, options.plainText);
        }
        last = tokenRe.lastIndex;
      }
      appendMarkdownText(parent, text.slice(last), options.plainText);
    }

    function appendLinkableLines(container, lines, attachments, options) {
      const withoutQuote = (line) => line.replace(/^(?:[ \t]*>[ \t]?)+/, '');
      let start = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const fence = matchMarkdownFence(withoutQuote(lines[i]));
        if (!fence) continue;
        if (start < i) appendInlineMarkdown(container, `${lines.slice(start, i).join('\n')}\n`, attachments, 0, options);
        const close = markdownFenceClose(fence);
        let end = i + 1;
        while (end < lines.length && !close.test(withoutQuote(lines[end]))) end += 1;
        start = end + 1;
        const fencedText = lines.slice(i, start).join('\n') + (start < lines.length ? '\n' : '');
        appendMarkdownText(container, fencedText, options.plainText);
        i = end;
      }
      if (start < lines.length) appendInlineMarkdown(container, lines.slice(start).join('\n'), attachments, 0, options);
    }

    function renderMarkdownToElement(container, rawText, attachments = [], options = {}) {
      container.textContent = '';
      const text = String(rawText || '').replace(/\r\n/g, '\n');
      const lines = text.split('\n');
      let i = 0;

      const matchHeading = (s) => s.match(/^ {0,3}(#{1,6})\s+(.+)$/);
      const isHorizontalRule = (s) => /^\s*(?:---+|___+|\*\*\*+)\s*$/.test(s);
      const isBlockquoteLine = (s) => /^\s*>\s?/.test(String(s || ''));
      const unorderedListMarker = /^\s*([-*+])\s+/;
      const orderedListMarker = /^\s*(\d+)([.)])\s+/;
      const startsOtherBlock = (s) => !s.trim() || matchMarkdownFence(s) || matchHeading(s)
        || isHorizontalRule(s) || isBlockquoteLine(s) || unorderedListMarker.test(s) || orderedListMarker.test(s);

      while (i < lines.length) {
        const line = lines[i];

        // Fenced code block (supports indented fences inside lists and ``` / ~~~)
        const fenceMatch = matchMarkdownFence(line);
        if (fenceMatch) {
          const fenceIndent = fenceMatch[1].length;
          const closeRe = markdownFenceClose(fenceMatch);
          const lang = (fenceMatch[3] || '').trim().split(/\s+/)[0] || 'code';
          const codeLines = [];
          i += 1;
          while (i < lines.length && !closeRe.test(lines[i])) {
            let codeLine = lines[i];
            if (fenceIndent > 0) {
              const leadSpaces = codeLine.match(/^ */)[0].length;
              codeLine = codeLine.slice(Math.min(leadSpaces, fenceIndent));
            }
            codeLines.push(codeLine);
            i += 1;
          }
          if (i < lines.length) i += 1;
          const wrap = document.createElement('div');
          wrap.className = 'md-code-wrap';
          const head = document.createElement('div');
          head.className = 'md-code-head';
          const langSpan = document.createElement('span');
          langSpan.className = 'md-code-lang';
          langSpan.textContent = formatCodeLangLabel(lang);
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'md-code-copy';
          copyBtn.setAttribute('aria-label', '复制代码');
          copyBtn.title = '复制';
          copyBtn.appendChild(createCodeCopyIconSvg(false));
          const codeText = codeLines.join('\n');
          let copyResetTimer = null;
          copyBtn.addEventListener('click', async () => {
            if (typeof copyRawText !== 'function') return;
            const ok = await copyRawText(codeText);
            if (!ok) return;
            if (copyResetTimer) clearTimeout(copyResetTimer);
            copyBtn.classList.add('is-copied');
            copyBtn.setAttribute('aria-label', '已复制');
            copyBtn.title = '已复制';
            copyBtn.replaceChildren(createCodeCopyIconSvg(true));
            copyResetTimer = setTimeout(() => {
              copyResetTimer = null;
              copyBtn.classList.remove('is-copied');
              copyBtn.setAttribute('aria-label', '复制代码');
              copyBtn.title = '复制';
              copyBtn.replaceChildren(createCodeCopyIconSvg(false));
            }, 1600);
          });
          head.appendChild(langSpan);
          head.appendChild(copyBtn);
          const pre = document.createElement('pre');
          const codeEl = document.createElement('code');
          highlightCodeToElement(codeEl, codeText, lang, options);
          pre.appendChild(codeEl);
          wrap.appendChild(head);
          wrap.appendChild(pre);
          container.appendChild(wrap);
          continue;
        }

        // Blank line
        if (!line.trim()) {
          i += 1;
          continue;
        }

        // Heading
        const headingMatch = matchHeading(line);
        if (headingMatch) {
          const level = headingMatch[1].length;
          const h = document.createElement(`h${level}`);
          appendInlineMarkdown(h, headingMatch[2].trim(), attachments, 0, options);
          container.appendChild(h);
          i += 1;
          continue;
        }

        // Horizontal rule
        if (isHorizontalRule(line)) {
          const hr = document.createElement('hr');
          hr.className = 'md-hr';
          container.appendChild(hr);
          i += 1;
          continue;
        }

        const tableHeader = !startsOtherBlock(line) && parseTableHeader(line, lines[i + 1]);
        if (tableHeader) {
          const { headers, aligns } = tableHeader;
          i += 2;
          const bodyRows = [];
          while (i < lines.length && !startsOtherBlock(lines[i])) {
            const { cells, hasPipe } = splitTableRow(lines[i]);
            if (!hasPipe) break;
            bodyRows.push(cells);
            i += 1;
          }

          const wrap = document.createElement('div');
          wrap.className = 'md-table-wrap';
          const table = document.createElement('table');
          table.className = 'md-table';

          const thead = document.createElement('thead');
          const headTr = document.createElement('tr');
          headers.forEach((cellText, idx) => {
            const th = document.createElement('th');
            const al = aligns[idx] || 'left';
            if (al !== 'left') th.className = `align-${al}`;
            appendInlineMarkdown(th, cellText, attachments, 0, options);
            headTr.appendChild(th);
          });
          thead.appendChild(headTr);
          table.appendChild(thead);

          if (bodyRows.length > 0) {
            const tbody = document.createElement('tbody');
            for (const rowCells of bodyRows) {
              const tr = document.createElement('tr');
              const colCount = Math.max(headers.length, rowCells.length);
              for (let c = 0; c < colCount; c += 1) {
                const td = document.createElement('td');
                const al = aligns[c] || 'left';
                if (al !== 'left') td.className = `align-${al}`;
                appendInlineMarkdown(td, rowCells[c] || '', attachments, 0, options);
                tr.appendChild(td);
              }
              tbody.appendChild(tr);
            }
            table.appendChild(tbody);
          }

          wrap.appendChild(table);
          container.appendChild(wrap);
          continue;
        }

        // Blockquote (handles both `> text` and bare `>` separator lines)
        if (isBlockquoteLine(line)) {
          const bq = document.createElement('blockquote');
          const qLines = [];
          while (i < lines.length && isBlockquoteLine(lines[i])) {
            qLines.push(lines[i].replace(/^\s*>\s?/, ''));
            i += 1;
          }
          appendLinkableLines(bq, qLines, attachments, options);
          container.appendChild(bq);
          continue;
        }

        // Unordered list
        const ulStartMatch = line.match(unorderedListMarker);
        if (ulStartMatch) {
          const ul = document.createElement('ul');
          for (let item = ulStartMatch; item?.[1] === ulStartMatch[1] && !matchMarkdownFence(lines[i]); item = lines[i]?.match(unorderedListMarker)) {
            const li = document.createElement('li');
            appendInlineMarkdown(li, lines[i].slice(item[0].length), attachments, 0, options);
            ul.appendChild(li);
            i += 1;
          }
          container.appendChild(ul);
          continue;
        }

        // Ordered list (preserves explicit start number when split by code blocks)
        const olStartMatch = line.match(orderedListMarker);
        if (olStartMatch) {
          const ol = document.createElement('ol');
          const startNum = Number(olStartMatch[1]);
          if (Number.isFinite(startNum) && startNum > 1) {
            ol.start = startNum;
          }
          for (let item = olStartMatch; item?.[2] === olStartMatch[2] && !matchMarkdownFence(lines[i]); item = lines[i]?.match(orderedListMarker)) {
            const li = document.createElement('li');
            appendInlineMarkdown(li, lines[i].slice(item[0].length), attachments, 0, options);
            ol.appendChild(li);
            i += 1;
          }
          container.appendChild(ol);
          continue;
        }

        // Paragraph (accumulate consecutive plain lines)
        const pLines = [];
        while (
          i < lines.length
          && !startsOtherBlock(lines[i])
          && !parseTableHeader(lines[i], lines[i + 1])
        ) {
          pLines.push(lines[i]);
          i += 1;
        }
        const p = document.createElement('p');
        appendInlineMarkdown(p, pLines.join('\n'), attachments, 0, options);
        container.appendChild(p);
      }
    }

    return {
      createNavigationLink,
      isMarkdownWebUrl,
      trimBareUrl,
      readMarkdownDestination,
      appendMarkdownText,
      appendExplicitMarkdown,
      appendInlineMarkdown,
      splitTableRow,
      parseTableHeader,
      matchMarkdownFence,
      markdownFenceClose,
      appendLinkableLines,
      renderMarkdownToElement,
    };
  }

  window.HubMarkdownRender = {
    create: createMarkdownRenderer,
    createNavigationLink,
    isMarkdownWebUrl,
    trimBareUrl,
    readMarkdownDestination,
    appendMarkdownText,
    isTableEscaped,
    inlineCodeSpans,
    maskInlineCodeContents,
    appendInlineCodeLabel,
    splitTableRow,
    parseTableHeader,
    matchMarkdownFence,
    markdownFenceClose,
  };
})();
