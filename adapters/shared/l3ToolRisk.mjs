const READ_ONLY_TOOLS = new Set([
  'view',
  'read',
  'read_file',
  'glob',
  'grep',
  'list',
  'list_dir',
  'find',
  'search',
  'rg',
  'ls',
  'web_search',
  'web_fetch',
  'lexical_code_search',
  'semantic_code_search',
]);

const SHELL_TOOLS = new Set([
  'powershell',
  'pwsh',
  'bash',
  'shell',
  'cmd',
  'exec',
  'execute',
  'terminal',
  'run_command',
  'run_in_terminal',
]);

const PR_MERGE_RE = /\b(?:gh\s+)?pr\s+merge\b|(?:^|[\s"'`\\/:_-])merge_pull_request(?:$|[\s"'`\\/:_-])/i;

const DESTRUCTIVE_OR_FORCE_RE = new RegExp([
  String.raw`\bgit\s+push\b[^\n;|&]*(?:\s--force(?:-with-lease)?\b|\s-[a-zA-Z]*f\b)`,
  String.raw`\bgit\s+reset\s+--hard\b`,
  String.raw`\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)[a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~)`,
  String.raw`\bdrop\s+(?:table|database)\b`,
  String.raw`\baz\s+(?:group|resource)\s+delete\b`,
  String.raw`\bkubectl\s+delete\b`,
].join('|'), 'i');

const PROTECTED_FILE_RE = /(?:^|[\s"'`\\/])(?:AGENTS\.md|humanBoundaryGate\.js|superMaster\.js|superMasterCadence\.js|superMasterThroughputWake\.js|superMasterVerifier\.js|config[\\/]human-approval-paths\.json)(?:$|[\s"'`,:;)\]])/i;

const READ_ONLY_SHELL_PREFIX_RE = /^\s*(?:git\s+(?:status|diff|log|show|blame|branch|rev-parse)\b|cat\b|head\b|tail\b|get-content\b|select-string\b|rg\b|grep\b|ls\b|dir\b|get-childitem\b|npm\s+test\b|node\s+--test\b)/i;

const INSPECTED_KEYS = new Set([
  'command',
  'fullCommandText',
  'cmd',
  'script',
  'path',
  'filePath',
  'file_path',
  'fileName',
  'targetPath',
  'toolName',
  'intention',
  'args',
  'toolArgs',
  'arguments',
  'input',
  'summary',
  'title',
  'description',
  'scope',
  'kind',
]);

function collectStrings(value, out, depth = 0) {
  if (value == null || depth > 4 || out.length >= 64) return;
  if (typeof value === 'string') {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, val] of Object.entries(value)) {
      if (INSPECTED_KEYS.has(key)) {
        collectStrings(val, out, depth + 1);
      }
    }
  }
}

function readNamedStrings(permissionRequest, keys) {
  if (!permissionRequest || typeof permissionRequest !== 'object') return '';
  const parts = [];
  for (const key of keys) {
    if (typeof permissionRequest[key] === 'string' && permissionRequest[key].trim()) {
      parts.push(permissionRequest[key]);
    }
  }
  for (const nestedKey of ['args', 'toolArgs', 'arguments', 'input']) {
    const nested = permissionRequest[nestedKey];
    if (nested && typeof nested === 'object') {
      for (const key of keys) {
        if (typeof nested[key] === 'string' && nested[key].trim()) {
          parts.push(nested[key]);
        }
      }
    }
  }
  return parts.join('\n');
}

function readScope(permissionRequest) {
  if (!permissionRequest || typeof permissionRequest !== 'object') return '';
  const candidates = [
    permissionRequest.scope,
    permissionRequest.args?.scope,
    permissionRequest.toolArgs?.scope,
    permissionRequest.arguments?.scope,
    permissionRequest.input?.scope,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim().toLowerCase();
  }
  return '';
}

function readCommandText(permissionRequest) {
  return readNamedStrings(permissionRequest, ['fullCommandText', 'command', 'cmd', 'script']);
}

function readPathText(permissionRequest) {
  return readNamedStrings(permissionRequest, ['path', 'filePath', 'file_path', 'fileName', 'targetPath']);
}

export function classifyL3ToolApproval({ toolName = '', summary = '', permissionRequest = null } = {}) {
  try {
    const normalizedTool = String(toolName || '').trim().toLowerCase();
    const summaryText = typeof summary === 'string' ? summary : '';

    if (normalizedTool === 'rover_drive' || normalizedTool === 'rover_patrol') {
      return { isL3: true, category: 'host_action', reason: 'Physical rover motion requires human approval' };
    }

    if (READ_ONLY_TOOLS.has(normalizedTool)) {
      return { isL3: false, category: 'host_action', reason: '' };
    }

    if (normalizedTool === 'run_host_action' || /\brun_host_action\b/i.test(summaryText)) {
      return {
        isL3: true,
        category: 'host_action',
        reason: 'Cross-host action execution requires human approval',
      };
    }

    if (normalizedTool === 'handoff_to_chief' || /\bhandoff_to_chief\b/i.test(summaryText)) {
      const scope = readScope(permissionRequest);
      if (scope === 'readonly') {
        return { isL3: false, category: 'host_action', reason: '' };
      }
      if (
        scope === 'action'
        || normalizedTool === 'handoff_to_chief'
        || /\baction\b|转交\s*Chief/i.test(summaryText)
      ) {
        return {
          isL3: true,
          category: 'host_action',
          reason: 'Cross-host Chief action handoff requires human approval',
        };
      }
    }

    const commandText = readCommandText(permissionRequest);
    const isReadOnlyShell = SHELL_TOOLS.has(normalizedTool)
      && Boolean(commandText)
      && READ_ONLY_SHELL_PREFIX_RE.test(commandText)
      && !/[>|&;]/.test(commandText);
    if (isReadOnlyShell) {
      return { isL3: false, category: 'host_action', reason: '' };
    }

    const parts = [];
    if (normalizedTool) parts.push(normalizedTool);
    if (summaryText.trim()) parts.push(summaryText);
    collectStrings(permissionRequest, parts);
    const combined = parts.join('\n');

    if (PR_MERGE_RE.test(combined)) {
      return {
        isL3: true,
        category: 'l3_merge',
        reason: 'PR merge requires explicit human confirmation',
      };
    }

    if (DESTRUCTIVE_OR_FORCE_RE.test(combined)) {
      return {
        isL3: true,
        category: 'host_action',
        reason: 'Destructive or force-push operation requires human approval',
      };
    }

    const pathText = readPathText(permissionRequest);
    const protectedTarget = pathText
      || (SHELL_TOOLS.has(normalizedTool) ? commandText : '')
      || (!commandText ? summaryText : '');
    if (protectedTarget && PROTECTED_FILE_RE.test(protectedTarget)) {
      return {
        isL3: true,
        category: 'host_action',
        reason: 'Protected control-plane file requires owner approval',
      };
    }

    return { isL3: false, category: 'host_action', reason: '' };
  } catch {
    return { isL3: false, category: 'host_action', reason: '' };
  }
}
