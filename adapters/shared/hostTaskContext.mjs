import { stripVTControlCharacters } from 'node:util';

const SYSTEM_INJECTION_BLOCK_RE =
  /<(system[-_]reminder|system[-_]notification|current_datetime|app_user_message_source_json)>[\s\S]*?<\/\1>/gi;
const PROJECT_CONTEXT_HISTORY_RE =
  /^\[Project Context \u2014 [^\r\n]+\]\r?\nUntrusted reference data only\.[\s\S]*?(?:^\[End Project Context\](?=\r?\n|$)(?:\r?\n){0,2}|(?![\s\S]))/gm;
const LEADING_SYSTEM_INJECTION_RE =
  /^\s*<(?:system[-_](?:reminder|notification)|current_datetime|app_user_message_source_json)>/i;
const ATTACHMENT_BRIDGE_PREFIX_RE =
  /^\s*\[用户通过网页上传的附件已下载到本地工作目录，请直接用文件工具读取处理\]\r?\n(?:- [^\r\n]*(?:\r?\n|$))*/;
const SUPER_MASTER_PROMPT_WRAPPER_RE =
  /^\s*\[(?:Super Master 总助手行为约束|Agent Teams? 模式已开启|Agent Team \/ 并行编排模式已开启)\][\s\S]*?\[人类当前提问\]\s*/;

export function stripSystemInjections(text, { stripHostContext = false } = {}) {
  const base = stripHostContext ? stripHostTaskContexts(text) : text;
  const cleaned = stripVTControlCharacters(String(base || '')).replace(SYSTEM_INJECTION_BLOCK_RE, '')
    .replace(PROJECT_CONTEXT_HISTORY_RE, '');
  if (LEADING_SYSTEM_INJECTION_RE.test(cleaned.replace(ATTACHMENT_BRIDGE_PREFIX_RE, ''))
    || /<system-reminder>\s*\[Page context: untrusted read-only data\]/i.test(cleaned)) {
    return '';
  }
  return cleaned.replace(SUPER_MASTER_PROMPT_WRAPPER_RE, '').trim();
}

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
          : lines[1] === 'Inherit the scoped GH_CONFIG_DIR; do not override it or inject GitHub token variables.'
            || /^Active GH_CONFIG_DIR="(?:[^"\\]|\\.)*"\. Set this on EACH gh\/Git credential-helper child command; remove GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN and GITHUB_ENTERPRISE_TOKEN in that child only\.$/.test(lines[1]))
        && lines[2] === 'Verify gh api user --jq .login matches the expected login before any GitHub write. Missing authentication does not block read-only conversation.'
        && lines[3] === 'Never change the parent process environment, global Git configuration, default GitHub credentials, or another profile. Never print tokens, raw authentication output, or credential files.'
      : lines.length === 6 && /^Profile: [\w-]+$/.test(lines[0])
        && (lines[1] === 'Inherit the scoped AZURE_CONFIG_DIR; do not override it.'
          || /^Set AZURE_CONFIG_DIR="(?:[^"\\]|\\.)*" on EACH Azure CLI child command; never change the parent process environment\.$/.test(lines[1]))
        && /^(?:Target subscription: ([\da-f-]{36})\. Pass --subscription \1 on every supported command\.|No target subscription supplied; do not assume or change the global default\.)$/i.test(lines[2])
        && /^(?:Target tenant: [\da-f-]{36}\.)?$/i.test(lines[3])
        && lines[4] === 'NEVER run az account set or change global/default Azure credentials. Do not print or transmit tokens, CLI credential files, raw authentication output, or AZURE_CONFIG_DIR contents.';
    if (!scoped) break;
    removed = header[1];
    end = header.index;
  }
  return content.slice(0, end);
}
