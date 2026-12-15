// Remove complete execution-prompt suffixes before native user history is relayed or truncated.
export function stripHostTaskContexts(text) {
  const content = String(text || '');
  const headers = /(?:^|(?:\r\n?|\n){1,2})\[Host (GitHub|Azure) task context - (?:explicit )?command scoping required; not a security sandbox\](?:\r\n?|\n)/g;
  let end = content.length;
  let removed = '';
  for (const header of Array.from(content.matchAll(headers)).reverse()) {
    // At most one Azure, followed by at most one GitHub (the bridge order).
    if (removed && !(removed === 'GitHub' && header[1] === 'Azure')) break;
    const block = content.slice(header.index + header[0].length, end).replace(/\r\n?/g, '\n').trimEnd();
    // Native logs have no separate Hub annotation field. Match the producer's
    // line structure, not merely its (quite quotable) header / Profile / close.
    const lines = block.split('\n');
    if (lines.at(-1) !== `[/Host ${header[1]} task context]`) break;
    const scoped = header[1] === 'GitHub'
      ? lines.length === 5 && /^Profile: [\w.-]+; hostname: github\.com; expected login: (?:[\w-]+|verify before writes)\.$/.test(lines[0])
        && (lines[0].startsWith('Profile: default;') ? lines[1] === 'Default configuration is read-only: never login, logout, switch accounts or change its files.'
          : /^Active GH_CONFIG_DIR="(?:[^"\\]|\\.)*"\. Set this on EACH gh\/Git credential-helper child command; remove GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN and GITHUB_ENTERPRISE_TOKEN in that child only\.$/.test(lines[1]))
        && lines[2] === 'Verify gh api user --jq .login matches the expected login before any GitHub write. Missing authentication does not block read-only conversation.'
        && lines[3] === 'Never change the parent process environment, global Git configuration, default GitHub credentials, or another profile. Never print tokens, raw authentication output, or credential files.'
      : lines.length === 6 && /^Profile: [\w-]+$/.test(lines[0])
        && /^Set AZURE_CONFIG_DIR="(?:[^"\\]|\\.)*" on EACH Azure CLI child command; never change the parent process environment\.$/.test(lines[1])
        && /^(?:Target subscription: ([\da-f-]{36})\. Pass --subscription \1 on every supported command\.|No target subscription supplied; do not assume or change the global default\.)$/i.test(lines[2])
        && /^(?:Target tenant: [\da-f-]{36}\.)?$/i.test(lines[3])
        && lines[4] === 'NEVER run az account set or change global/default Azure credentials. Do not print or transmit tokens, CLI credential files, raw authentication output, or AZURE_CONFIG_DIR contents.';
    if (!scoped) break;
    removed = header[1];
    end = header.index;
  }
  return content.slice(0, end);
}
