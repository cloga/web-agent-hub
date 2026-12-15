// Remove complete execution-prompt suffixes before native user history is relayed or truncated.
export function stripHostTaskContexts(text) {
  const content = String(text || '');
  const headers = /(?:^|(?:\r\n?|\n){1,2})\[Host (GitHub|Azure) task context - (?:explicit )?command scoping required; not a security sandbox\](?:\r\n?|\n)/g;
  let end = content.length;
  for (const header of Array.from(content.matchAll(headers)).reverse()) {
    const block = content.slice(header.index + header[0].length, end).replace(/\r\n?/g, '\n').trimEnd();
    const close = `\n[/Host ${header[1]} task context]`;
    if (!block.startsWith('Profile: ') || !block.endsWith(close)) break;
    end = header.index;
  }
  return content.slice(0, end);
}
