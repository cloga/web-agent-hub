import path from 'node:path';
import fs from 'node:fs';

const SAFE_READ_TOOLS = new Set([
  'view',
  'read',
  'read_file',
  'read_image',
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

const BUILTIN_TURN_LIFECYCLE_TOOLS = new Set(['task_complete', 'report_intent']);

export function isTurnLifecycleToolName(name) {
  return BUILTIN_TURN_LIFECYCLE_TOOLS.has(String(name || '').trim().toLowerCase());
}

export const READONLY_EXCLUDED_TOOLS = Object.freeze([
  'powershell', 'bash', 'shell', 'cmd', 'exec', 'execute', 'terminal',
  'pwsh', 'run_command', 'run_in_terminal', 'run_code', 'python', 'node', 'gh', 'gh_cli', 'gh-cli',
  'write_powershell', 'read_powershell', 'stop_powershell',
  'edit', 'create', 'write', 'write_file', 'edit_file', 'create_file',
  'delete', 'delete_file', 'remove', 'remove_file', 'apply_patch',
  'str_replace_editor', 'str_replace', 'replace_string_in_file',
  'multi_replace_string_in_file', 'insert_edit_into_file',
  'task', 'agent', 'launch_agent', 'run_dynamic_workflow', 'sql',
]);

const UNSAFE_READONLY_TOOL_RE = /(?:^|[-_.:/])(powershell|pwsh|bash|shell|cmd|exec|execute|terminal|write|edit|create|delete|remove|patch|apply|replace|insert|update|push|merge|upload|send|post)(?:$|[-_.:/])/i;
const GITHUB_TOOL_PREFIX_RE = /^(?:github-mcp-server[-_.]|github[-_.]|mcp__github(?:-mcp-server)?__)/;
export const GITHUB_MCP_READ_TOOLS = Object.freeze([
  'get_file_contents', 'list_branches', 'search_code', 'search_repositories',
  'get_copilot_space', 'list_copilot_spaces', 'search_users',
  'issue_read', 'list_issues', 'search_issues',
  'pull_request_read', 'list_pull_requests', 'search_pull_requests',
  'get_commit', 'list_commits',
  'actions_get', 'actions_list', 'get_job_logs',
]);
const GITHUB_MCP_READ_TOOL_SET = new Set(GITHUB_MCP_READ_TOOLS);
const ADO_MCP_PREFIX_RE = /^(?:(ado|azure-devops)[-_.]|mcp__(ado|azure-devops)__|mcp_(ado|azure-devops)_)(?:mcp_ado_)?/;
const ADO_MCP_SERVERS = new Set(['ado', 'azure-devops']);
const ADO_MCP_READ_TOOLS = new Set([
  'repo_repository', 'repo_get_repo_by_name_or_id',
  'repo_pull_request', 'repo_get_pull_request_by_id', 'repo_list_pull_request_policy_evaluations',
  'repo_pull_request_thread',
  'repo_list_pull_request_iterations', 'repo_list_pull_request_iteration_changes', 'repo_get_pull_request_changes',
  'repo_file', 'repo_get_file_content', 'repo_list_directory',
  'pipelines_build', 'pipelines_list_builds', 'pipelines_get_builds', 'pipelines_get_build_status',
  'pipelines_get_run',
]);
const ACTIONS_MUTATION_RE = /(?:^|[-_.:/])(?:rerun|cancel|trigger|dispatch)(?:$|[-_.:/])/i;

export function isGitHubMcpTool(name) {
  return GITHUB_TOOL_PREFIX_RE.test(name);
}

export function isAdoMcpTool(name) {
  return ADO_MCP_PREFIX_RE.test(name);
}

export function adoMcpToolServer(name) {
  const prefix = ADO_MCP_PREFIX_RE.exec(name);
  return prefix ? (prefix[1] || prefix[2] || prefix[3]) : '';
}

export function isAdoMcpServer(name) {
  return ADO_MCP_SERVERS.has(String(name || '').trim().toLowerCase());
}

export const SUPER_MASTER_PROJECT_TOOLS = new Set(['list_projects', 'create_project']);

const TURN_DIAGNOSTICS = new Set(['read_tool_output_slice', 'git_readonly']);
export const READONLY_DIAGNOSTIC_TOOLS = new Set(['inspect_host_readonly', ...TURN_DIAGNOSTICS]);
export const READONLY_CHIEF_TOOLS = new Set([
  'get_global_directory', 'list_repo_pull_requests', 'get_github_auth_status', 'list_projects',
  'ask_agents', 'get_task_status', 'read_session_reference', 'get_host_telemetry', 'read_memory_entries',
  'read_a2a_payload', 'read_tool_output_slice', 'get_quick_summary', 'start_background_research',
]);

export function isReadonlyDiagnosticTool(name) {
  return READONLY_DIAGNOSTIC_TOOLS.has(String(name || '').trim().toLowerCase());
}

export function isTurnReadonlyDiagnostic(name) {
  return TURN_DIAGNOSTICS.has(name);
}

export const SUPER_MASTER_HUB_ORCHESTRATION_TOOLS = new Set([
  'get_global_directory',
  'get_project_directory',
  'list_repo_pull_requests',
  'get_github_auth_status',
  ...SUPER_MASTER_PROJECT_TOOLS,
  'ask_agents',
  'dispatch_task',
  'append_task',
  'get_task_status',
  'stop_task',
  'verify_task',
  'read_session_reference',
  'read_a2a_payload',
  'read_memory_entries',
  'get_host_telemetry',
  'get_quick_summary',
  'start_background_research',
  'request_model_escalation',
  'cloud_cost_get',
  'list_devices',
  'device_command',
  'device_get_diagnostics',
  'device_take_photo',
  'device_show_image',
  'screen_push',
  'device_move_head',
  'device_set_led',
  'device_set_volume',
  'werewolf_start_game',
  'werewolf_get_status',
  'werewolf_stop_game',
  'smart_home_list',
  'weather_get',
  'smart_home_control',
  'music_control',
  'tv_play_video',
  'tv_capture_screen',
  'tv_remote_control',
  'request_human_decision',
  'handoff_to_chief',
  'read_chief_handoff_result',
  'ask_host_readonly',
  'read_host_action_result',
  'manage_task_followup',
  'manage_watch_batch',
  'triage_reassign',
  'triage_report_unresolved',
]);

export function resolveTurnLocalEditPolicy(payload, trustedInteractive) {
  const policy = String(payload.localEditPolicy || '').trim().toLowerCase();
  if (payload.isSuperMaster) return policy === 'allow_local_edit' ? 'orchestrate_only' : policy;
  if (payload.sessionRole !== 'project_coordinator') return '';
  return trustedInteractive === true && payload.scopeKind !== 'fleet_ops' && payload.localEditPolicy === 'allow_local_edit'
    ? 'allow_local_edit' : 'orchestrate_only';
}

export function needsSeparateProjectLeadTurn(payload, running, trustedInteractive) {
  const activePolicy = running.projectLeadLocalEditPolicy;
  return activePolicy === 'allow_local_edit'
    || (payload?.sessionRole === 'project_coordinator' && (activePolicy !== 'orchestrate_only'
      || resolveTurnLocalEditPolicy(payload, trustedInteractive) !== 'orchestrate_only'));
}

export function resolveTurnExecutionMode(payload, localEditPolicy) {
  const rawMode = String(payload.executionMode || (payload.autoApprove ? 'autopilot' : 'hitl')).toLowerCase();
  const mode = ['autopilot', 'hitl', 'readonly', 'no_tools'].includes(rawMode) ? rawMode : 'hitl';
  if (payload.phaseProfile === 'stackchan') return mode === 'no_tools' ? mode : 'readonly';
  // Peer messages can never authorize autopilot, even in a privileged turn.
  if (payload.isPeerMessage) return mode === 'readonly' ? 'readonly' : 'hitl';
  return mode !== 'no_tools' && isSuperMasterRestrictedLocalEditPolicy(localEditPolicy) ? 'readonly' : mode;
}

export function isSuperMasterRestrictedLocalEditPolicy(localEditPolicy) {
  const norm = String(localEditPolicy || '').trim().toLowerCase();
  return norm === 'orchestrate_only' || norm === 'readonly';
}

export function isToolAllowedUnderLocalEditPolicy(toolName, localEditPolicy, { serverName, kind } = {}) {
  if (!isSuperMasterRestrictedLocalEditPolicy(localEditPolicy)) return true;
  const name = String(toolName || '').trim().toLowerCase();
  if (!name) return false;
  if (BUILTIN_TURN_LIFECYCLE_TOOLS.has(name)) {
    const requestKind = String(kind || '').trim().toLowerCase();
    return !serverName && (!requestKind || requestKind === 'hook');
  }
  if (SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has(name)) return !serverName;
  if (isTurnReadonlyDiagnostic(name)) return !serverName && (!kind || kind === 'custom-tool' || kind === 'hook');
  if (UNSAFE_READONLY_TOOL_RE.test(name) || ACTIONS_MUTATION_RE.test(name) || READONLY_EXCLUDED_TOOLS.includes(name)) return false;
  if (SAFE_READ_TOOLS.has(name)) return true;
  if (isAdoMcpTool(name)) return ADO_MCP_READ_TOOLS.has(name.replace(ADO_MCP_PREFIX_RE, ''));
  return isGitHubMcpTool(name) && GITHUB_MCP_READ_TOOL_SET.has(name.replace(GITHUB_TOOL_PREFIX_RE, ''));
}

export function isRestrictedToolMode({ executionMode, localEditPolicy } = {}) {
  return executionMode === 'no_tools' || executionMode === 'readonly'
    || isSuperMasterRestrictedLocalEditPolicy(localEditPolicy);
}

export function toolPolicyPrompt({ executionMode, localEditPolicy, allowReadonlyDiagnostics = false, gitReadonlyAvailable = false } = {}) {
  if (executionMode === 'no_tools') {
    return 'No-tools game isolation: no tools, skills, agents, shell commands, or file access are available. Answer directly.';
  }
  if (!isRestrictedToolMode({ executionMode, localEditPolicy })) return '';
  const base = 'Read-only local tool boundary: use view/read/read_image/grep/glob/list/search/web_fetch/web_search'
    + (gitReadonlyAvailable ? ', git_readonly (local log, show, status, diff_stat, blame)' : '')
    + (allowReadonlyDiagnostics ? ', inspect_host_readonly (allowlisted zero-shell host diagnostics), ' : ' ')
    + 'or read-only MCP tools. '
    + 'Do not execute shell commands, edit files, run code, or delegate to unrestricted local agents. '
    + 'A denied tool call is not a cancelled task: continue this turn using read-only tools.';
  return isSuperMasterRestrictedLocalEditPolicy(localEditPolicy)
    ? `${base} Registered Hub orchestration tools remain available; use dispatch_task for authorized project-node changes.`
    : base;
}

export function isPermissionAllowedUnderLocalEditPolicy(req = {}, localEditPolicy = 'readonly') {
  const kind = String(req.kind || '').trim().toLowerCase();
  const name = String(req.toolName || '').trim().toLowerCase();
  const serverName = String(req.serverName || '').trim().toLowerCase();
  if (req.readOnly === false || req.managedApprovalRequired === true || req.requestSandboxBypass === true) return false;
  if (UNSAFE_READONLY_TOOL_RE.test(kind) || READONLY_EXCLUDED_TOOLS.includes(kind)) return false;
  if (READONLY_DIAGNOSTIC_TOOLS.has(name)) {
    return (kind === 'custom-tool' || kind === 'hook') && !req.serverName && req.registeredHubTool === true;
  }
  if (SUPER_MASTER_PROJECT_TOOLS.has(name)) {
    if (kind !== 'mcp' || !serverName) {
      return kind === 'custom-tool' && !req.serverName && req.registeredHubTool === true;
    }
  } else if ((kind === 'mcp' || kind === 'custom-tool') && SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has(name)) {
    return !req.serverName;
  }
  if (name && (UNSAFE_READONLY_TOOL_RE.test(name) || READONLY_EXCLUDED_TOOLS.includes(name))) return false;
  const adoToolServer = adoMcpToolServer(name);
  if (adoToolServer || isAdoMcpServer(serverName)) {
    if (!name || (kind !== 'mcp' && kind !== 'hook') || (adoToolServer && serverName && adoToolServer !== serverName)) return false;
    return isToolAllowedUnderLocalEditPolicy(adoToolServer ? name : `${serverName}-${name}`, 'readonly');
  }
  if (isSuperMasterRestrictedLocalEditPolicy(localEditPolicy) && BUILTIN_TURN_LIFECYCLE_TOOLS.has(name)) {
    return kind === 'hook' && isToolAllowedUnderLocalEditPolicy(name, localEditPolicy, req);
  }
  if (kind === 'mcp') {
    if (!name || ACTIONS_MUTATION_RE.test(name)) return false;
    const githubServer = serverName === 'github' || serverName === 'github-mcp-server';
    if (githubServer) {
      return isToolAllowedUnderLocalEditPolicy(isGitHubMcpTool(name) ? name : `${serverName}-${name}`, 'readonly');
    }
    const qualifiedName = serverName && serverName !== name ? `${serverName}-${name}` : name;
    if (isGitHubMcpTool(qualifiedName) || isGitHubMcpTool(name) || name.startsWith('actions_')) {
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
    throw Object.assign(new Error(`No workspace configured for member "${key}".`), { code: 'ENOENT' });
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
  let realPath;
  try {
    realPath = fs.realpathSync(resolved);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw Object.assign(new Error(`指定的工作目录不存在：${resolved}`), { code: 'ENOENT' });
  }
  const stat = fs.statSync(realPath);
  if (!stat.isDirectory()) {
    throw Object.assign(new Error(`指定路径不是文件夹：${realPath}`), { code: 'ENOTDIR' });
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
