// Only the discovery fields are needed; never load or execute a skill body.
export function parseSkillFrontmatter(markdownText, fallbackName = '') {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(markdownText || ''));
  const result = { name: fallbackName, description: '' };
  if (!match) return result;
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const field = /^(name|description):\s*(.*)$/.exec(lines[i]);
    if (!field) continue;
    let value = field[2].trim();
    if (/^[>|][+-]?(?:\s+#.*)?$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1])) {
        block.push(lines[++i]);
      }
      const indent = Math.min(...block.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)[0].length));
      const content = block.map((line) => line.slice(indent)).join('\n');
      const folded = value[0] === '>' ? content.replace(/([^\n])\n(?=[^\n])/g, '$1 ') : content;
      value = value.includes('-') ? folded.replace(/\n+$/, '') : `${folded.replace(/\n+$/, '')}\n`;
    } else {
      const quoted = value.startsWith('"') || value.startsWith("'");
      const continuation = [value];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1])) {
        const line = lines[++i].trim();
        if (!quoted && line.startsWith('#')) continue;
        continuation.push(quoted ? line : line.replace(/\s+#.*$/, ''));
      }
      if (!quoted) continuation[0] = continuation[0].replace(/\s+#.*$/, '');
      value = continuation.join('\n')
        .replace(/\\\n[ \t]*/g, (match) => continuation[0].startsWith('"') ? '' : match)
        .replace(/\n+/g, (breaks) => breaks.length === 1 ? ' ' : '\n'.repeat(breaks.length - 1));
      if (value.startsWith('"')) {
        const scalar = /^("(?:\\.|[^"\\])*")/.exec(value);
        if (!scalar) continue;
        try { value = JSON.parse(scalar[1].replace(/\n/g, '\\n')); } catch { continue; }
      } else if (value.startsWith("'")) {
        const scalar = /^'((?:''|[^'])*)'/.exec(value);
        if (!scalar) continue;
        value = scalar[1].replace(/''/g, "'");
      } else {
        value = value.trim();
      }
    }
    if (value) result[field[1]] = value;
  }
  return result;
}
