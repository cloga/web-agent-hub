import path from 'node:path';
import fs from 'node:fs';

const SAFE_READ_TOOLS = new Set([
  'view',
  'read',
  'read_file',
  'glob',
  'grep',
  'list',
  'list_dir',
  'find',
  'web_search',
  'web_fetch',
  'lexical_code_search',
  'semantic_code_search',
  'search',
  'rg',
  'ls',
]);

export function isBuiltinReadTool(name) {
  return SAFE_READ_TOOLS.has(String(name || '').trim().toLowerCase());
}

export const READONLY_EXCLUDED_TOOLS = Object.freeze([
  'powershell', 'bash', 'shell', 'cmd', 'exec', 'execute', 'terminal',
  'pwsh', 'run_command', 'run_in_terminal', 'run_code', 'python', 'node',
  'write_powershell', 'read_powershell', 'stop_powershell',
  'edit', 'create', 'write', 'write_file', 'edit_file', 'create_file',
  'delete', 'delete_file', 'remove', 'remove_file', 'apply_patch',
  'str_replace_editor', 'str_replace', 'replace_string_in_file',
  'multi_replace_string_in_file', 'insert_edit_into_file',
  'task', 'agent', 'launch_agent', 'run_dynamic_workflow', 'sql',
]);

const UNSAFE_READONLY_TOOL_RE = /(?:^|[-_.:/])(powershell|pwsh|bash|shell|cmd|exec|execute|terminal|write|edit|create|delete|remove|patch|apply|replace|insert|update|push|merge|upload|send|post)(?:$|[-_.:/])/i;
const GITHUB_READ_TOOL_RE = /^(?:github-mcp-server[-_.]|github[-_.]|mcp__github(?:-mcp-server)?__)(?:get_|list_|search_|actions_(?:list|get)$|(?:issue|pull_request)_read$)/;
const GITHUB_TOOL_PREFIX_RE = /^(?:github-mcp-server[-_.]|github[-_.]|mcp__github(?:-mcp-server)?__)/;
const ACTIONS_MUTATION_RE = /(?:^|[-_.:/])(?:rerun|cancel|trigger|dispatch)(?:$|[-_.:/])/i;

export const SUPER_MASTER_HUB_ORCHESTRATION_TOOLS = new Set([
  'get_global_directory',
  'ask_agents',
  'dispatch_task',
  'append_task',
  'get_task_status',
  'stop_task',
  'verify_task',
  'read_session_reference',
  'manage_task_followup',
  'triage_reassign',
  'triage_report_unresolved',
]);

export function isSuperMasterRestrictedLocalEditPolicy(localEditPolicy) {
  const norm = String(localEditPolicy || '').trim().toLowerCase();
  return norm === 'orchestrate_only' || norm === 'readonly';
}

export function isToolAllowedUnderLocalEditPolicy(toolName, localEditPolicy) {
  if (!isSuperMasterRestrictedLocalEditPolicy(localEditPolicy)) return true;
  const name = String(toolName || '').trim().toLowerCase();
  if (!name) return false;
  if (SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has(name)) return true;
  if (UNSAFE_READONLY_TOOL_RE.test(name) || ACTIONS_MUTATION_RE.test(name) || READONLY_EXCLUDED_TOOLS.includes(name)) return false;
  if (SAFE_READ_TOOLS.has(name)) return true;
  return GITHUB_READ_TOOL_RE.test(name);
}

export function isRestrictedToolMode({ executionMode, localEditPolicy } = {}) {
  return executionMode === 'no_tools' || executionMode === 'readonly'
    || isSuperMasterRestrictedLocalEditPolicy(localEditPolicy);
}

export function toolPolicyPrompt({ executionMode, localEditPolicy } = {}) {
  if (executionMode === 'no_tools') {
    return 'No-tools game isolation: no tools, skills, agents, shell commands, or file access are available. Answer directly.';
  }
  if (!isRestrictedToolMode({ executionMode, localEditPolicy })) return '';
  return 'Read-only local tool boundary: use view/read/grep/glob/list/search/web_fetch/web_search or read-only MCP tools. '
    + 'Do not execute shell commands, edit files, run code, or delegate to unrestricted local agents. '
    + 'A denied tool call is not a cancelled task: continue this turn using read-only tools. '
    + 'Registered Hub orchestration tools remain available; use dispatch_task for authorized project-node changes.';
}

export function isPermissionAllowedUnderLocalEditPolicy(req = {}, localEditPolicy = 'readonly') {
  const kind = String(req.kind || '').trim().toLowerCase();
  const name = String(req.toolName || '').trim().toLowerCase();
  if (req.readOnly === false || req.managedApprovalRequired === true || req.requestSandboxBypass === true) return false;
  if (UNSAFE_READONLY_TOOL_RE.test(kind) || READONLY_EXCLUDED_TOOLS.includes(kind)) return false;
  if (name && (UNSAFE_READONLY_TOOL_RE.test(name) || READONLY_EXCLUDED_TOOLS.includes(name))) return false;
  if (kind === 'mcp') {
    if (SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has(name)) return !req.serverName;
    if (!name || ACTIONS_MUTATION_RE.test(name)) return false;
    const serverName = String(req.serverName || '').trim().toLowerCase();
    const qualifiedName = serverName && serverName !== name ? `${serverName}-${name}` : name;
    if (GITHUB_TOOL_PREFIX_RE.test(qualifiedName) || GITHUB_TOOL_PREFIX_RE.test(name) || name.startsWith('actions_')) {
      return isToolAllowedUnderLocalEditPolicy(qualifiedName, 'readonly');
    }
    return req.readOnly === true || isToolAllowedUnderLocalEditPolicy(qualifiedName, localEditPolicy);
  }
  if (kind === 'read' || kind === 'url') {
    return !name || isToolAllowedUnderLocalEditPolicy(name, localEditPolicy);
  }
  if (kind && kind !== 'custom-tool' && !SAFE_READ_TOOLS.has(kind)) return false;
  return isToolAllowedUnderLocalEditPolicy(name || kind, localEditPolicy);
}

const UNSAFE_KID_TOOL_PATTERNS = [
  /bash/i,
  /shell/i,
  /powershell/i,
  /cmd/i,
  /exec/i,
  /terminal/i,
  /delete/i,
  /remove/i,
  /rm/i,
  /system/i,
];

export function resolveMemberWorkspace(workspaceKey, workspacesMap = {}, baseRoot = '') {
  const key = String(workspaceKey || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!key) {
    throw new Error('Missing member workspaceKey.');
  }
  const explicit = workspacesMap[key];
  if (explicit) {
    return path.resolve(explicit);
  }
  if (!baseRoot) {
    throw new Error(`No workspace configured for member "${key}".`);
  }
  const rootResolved = path.resolve(baseRoot);
  const candidate = path.resolve(rootResolved, key);
  const rel = path.relative(rootResolved, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Workspace path traversal blocked for "${key}".`);
  }
  return candidate;
}

const SENSITIVE_WORKSPACE_PATTERNS = [
  /^[a-z]:[\\/]windows(?:[\\/]|$)/i,
  /^[a-z]:[\\/]program files(?: \(x86\))?(?:[\\/]|$)/i,
  /^[a-z]:[\\/]programdata(?:[\\/]|$)/i,
  /^\/(?:etc|root|system|private\/etc|var\/run)(?:\/|$)/i,
  /(?:^|[\\/])\.(?:ssh|aws|azure|gnupg|dsh)(?:[\\/]|$)/i,
];

const COPILOT_DIR_RE = /(?:^|[\\/])\.copilot(?:[\\/]|$)/i;
const ALLOWED_COPILOT_REPO_RE = /(?:^|[\\/])\.copilot[\\/](?:repos|worktrees)[\\/][^\\/]+(?:[\\/]|$)/i;

function isSensitiveWorkspacePath(realPath) {
  if (SENSITIVE_WORKSPACE_PATTERNS.some((re) => re.test(realPath))) {
    return true;
  }
  if (COPILOT_DIR_RE.test(realPath) && !ALLOWED_COPILOT_REPO_RE.test(realPath)) {
    return true;
  }
  return false;
}

function isPathInsideOrEqual(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function validateRequestedWorkspacePath(requestedPath, { role = 'family', allowedWorkspacePaths = [] } = {}) {
  const raw = String(requestedPath || '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('无效的工作目录路径。');
  }
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved)) {
    throw new Error(`指定的工作目录不存在：${resolved}`);
  }
  const realPath = fs.realpathSync(resolved);
  const stat = fs.statSync(realPath);
  if (!stat.isDirectory()) {
    throw new Error(`指定路径不是文件夹：${realPath}`);
  }
  if (isSensitiveWorkspacePath(realPath)) {
    throw new Error(`安全策略拦截：禁止将系统或凭据目录设为工作区（${realPath}）。`);
  }

  if (role !== 'owner') {
    const normalizedAllowed = (Array.isArray(allowedWorkspacePaths) ? allowedWorkspacePaths : [])
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => {
        try { return fs.realpathSync(p); } catch { return path.resolve(p); }
      });
    const permitted = normalizedAllowed.some((root) => isPathInsideOrEqual(root, realPath));
    if (!permitted) {
      throw new Error('安全策略拦截：非管理员仅可使用已授权的工作区目录。');
    }
  }
  return realPath;
}

export function ensureWorkspaceDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

const HIGH_RISK_TOOL_PATTERNS = [
  /delete/i,
  /remove/i,
  /\brm\b/i,
  /unlink/i,
  /wipe/i,
  /format/i,
  /shutdown/i,
  /reboot/i,
  /registry/i,
  /elevat/i,
];

const HIGH_RISK_SUMMARY_PATTERNS = [
  /danger-full-access/i,
  /sandbox_permissions/i,
  /escalat/i,
  /elevat/i,
  /\b(icacls|takeown|runas|sudo|chmod|chown)\b/i,
  /windows\s+.*权限|修复.*权限|acl/i,
  /outside\s+workspace|工作区外/i,
  /\b(remove-item|rmdir|format-volume|shutdown|restart-computer|stop-process|taskkill)\b/i,
  /\brm\s+-[a-z]*[rf]/i,
  /\bdel\s+\/[a-z]/i,
  /\breg\s+(add|delete)\b/i,
  /\\windows\\system32/i,
];

export function isHighRiskApproval(toolName, summary = '') {
  const name = String(toolName || '').trim();
  const text = String(summary || '');
  if (HIGH_RISK_TOOL_PATTERNS.some((re) => re.test(name))) {
    return true;
  }
  if (text && HIGH_RISK_SUMMARY_PATTERNS.some((re) => re.test(text))) {
    return true;
  }
  return false;
}

/**
 * Decide whether an approval request should be auto-allowed, auto-rejected, or relayed to Web UI.
 * Returns: { action: 'allow' | 'reject' | 'relay', reason: string }
 */
export function evaluateApprovalPolicy({ approvalPolicy, role, toolName, summary = '' }) {
  const name = String(toolName || '').trim().toLowerCase();
  const policy = approvalPolicy || (role === 'kid' ? 'deny_unsafe' : 'workspace_auto_relay_danger');

  if (policy === 'deny_unsafe' || role === 'kid') {
    if (SAFE_READ_TOOLS.has(name)) {
      return { action: 'allow', reason: 'kid_safe_read_tool' };
    }

    if (UNSAFE_KID_TOOL_PATTERNS.some((re) => re.test(name))) {
      return { action: 'reject', reason: 'kid_unsafe_tool_blocked' };
    }
    return { action: 'reject', reason: 'kid_default_deny_non_read' };
  }

  if (policy === 'workspace_auto_relay_danger') {
    if (isHighRiskApproval(name, summary)) {
      return { action: 'relay', reason: 'high_risk_requires_confirmation' };
    }
    return { action: 'allow', reason: 'workspace_routine_auto_allowed' };
  }

  if (policy === 'safe_auto_relay_rest') {
    if (SAFE_READ_TOOLS.has(name)) {
      return { action: 'allow', reason: 'family_safe_read_tool' };
    }
    return { action: 'relay', reason: 'family_requires_confirmation' };
  }

  return { action: 'relay', reason: 'explicit_relay_all' };
}

export function selectRoleModel({
  intent, requestedModel, defaultModel, reasoningEffort, tools, vision, minPromptTokens = 1, models,
} = {}) {
  if (!['routine', 'strong'].includes(intent) || !Array.isArray(models)) return '';
  const effort = reasoningEffort || (intent === 'strong' ? 'xhigh' : 'medium');
  if (intent === 'strong' && !['xhigh', 'max'].includes(effort)) return '';
  const byId = new Map();
  for (const entry of models) {
    if (typeof entry?.id !== 'string' || !entry.id || entry.id === 'auto' || entry.id !== entry.id.trim()) continue;
    byId.set(entry.id, byId.has(entry.id) ? null : entry);
  }
  const eligible = [...byId.values()].filter((entry) => {
    if (!entry || entry.policy?.state !== 'enabled' || (requestedModel && entry.id !== requestedModel)) return false;
    const { supports, limits } = entry.capabilities || {};
    return (!tools || supports?.toolCalls === true)
      && (!vision || supports?.vision === true)
      && Number.isFinite(limits?.max_prompt_tokens) && limits.max_prompt_tokens >= minPromptTokens
      && Array.isArray(entry.supportedReasoningEfforts) && entry.supportedReasoningEfforts.includes(effort)
      && (entry.id === requestedModel || entry.id === defaultModel
        || (entry.billing?.multiplier === 0 && !entry.billing?.tokenPrices));
  });
  const free = eligible.filter((entry) => entry.billing?.multiplier === 0 && !entry.billing?.tokenPrices);
  const best = free.length ? free : eligible;
  if (best.length === 1) return best[0].id;
  // Equal evidence cannot justify a preference based on ID or catalog order.
  return best.find((entry) => entry.id === defaultModel)?.id || '';
}
