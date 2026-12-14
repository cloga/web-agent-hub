(() => {
  'use strict';

  function isTableEscaped(text, index) {
    let start = index;
    while (text[start - 1] === '\\') start -= 1;
    return (index - start) % 2 === 1;
  }

  function tableCodeSpans(text) {
    const runs = [...text.matchAll(/`+/g)].map(({ 0: ticks, index }) => ({ index, length: ticks.length }));
    const nextByLength = new Map();
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const run = runs[i];
      run.opening = run.index + Number(isTableEscaped(text, run.index));
      run.close = nextByLength.get(run.index + run.length - run.opening);
      nextByLength.set(run.length, run.index);
    }
    const spans = new Map();
    let end = 0;
    for (const { index, length, opening, close } of runs) {
      if (index < end || close === undefined) continue;
      const openEnd = index + length;
      end = close + openEnd - opening;
      spans.set(opening, { openEnd, close, end });
    }
    return spans;
  }

  function maskTableCodeContents(text, spans) {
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

  function splitTableRow(line) {
    const text = line.trim();
    const spans = tableCodeSpans(text);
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

  window.MarkdownTable = Object.freeze({ tableCodeSpans, maskTableCodeContents, splitTableRow, parseTableHeader });
})();
